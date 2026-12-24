import { useCallback, useEffect, useMemo, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  Activity,
  Archive,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Globe,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  fetchObservatory,
  formatCompactNumber,
  formatDraftReviewFeedback,
  formatRelativeTime,
  hubFetch,
  type BotSummary,
  type CronJobRecord,
  type DraftReviewResponse,
  type ObservatoryOverview,
  type ObservatoryRangePreset,
  type SkillDraftRecord,
} from "../lib/api.js";
import { computeCacheHitPercent } from "../lib/chat-stream.js";
import { macDragRegionProps } from "../lib/platform.js";
import { formatDurationHuman } from "../lib/rollover-chains.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";
import { describeCronExpression } from "./BotHubView.js";

type ObservatorySubTab = "metrics" | "cron" | "drafts";
type LatencyMetricMode = "avg" | "max";

export interface ObservatoryViewProps {
  hubUrl: string;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  bots: BotSummary[];
  /** Optional active theme for MarkdownRenderer inside Knowledge Draft cards. */
  theme?: "light" | "dark";
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  /** Optional callback invoked when a Cron dry-run spawns a new session. */
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
}

interface AggregatedToolStat {
  key: string;
  label: string;
  category: string;
  calls: number;
  errors: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

/**
 * Canonicalizes raw or pre-normalized tool names into clean Observatory buckets
 * (`File`, `Shell`, `Search`, `MCP:<name>`, etc.) so legacy path-suffixed entries
 * never flood the chart with dozens of duplicate rows (PR-C-6).
 */
function canonicalizeObservatoryTool(rawName: string, rawCategory?: string): {
  label: string;
  category: string;
} {
  const single = rawName.replace(/\s+/g, " ").trim();
  if (!single) return { label: "Tool", category: rawCategory || "Other" };

  // MCP tools keep their specific tool identifier under `MCP:<name>`
  const mcpPrefixed = /^MCP\s*:\s*(.+)$/i.exec(single);
  if (mcpPrefixed?.[1]) {
    const clean = `MCP:${mcpPrefixed[1].trim()}`;
    return { label: clean, category: "MCP" };
  }
  const mcpDouble = /^mcp__([^_]+)__(.+)$/i.exec(single);
  if (mcpDouble?.[2]) {
    return { label: `MCP:${mcpDouble[2].trim()}`, category: "MCP" };
  }
  const mcpColon = /^mcp:([^:]+):(.+)$/i.exec(single);
  if (mcpColon?.[2]) {
    return { label: `MCP:${mcpColon[2].trim()}`, category: "MCP" };
  }
  if (/^nous_[a-z0-9_]+$/i.test(single)) {
    return { label: `MCP:${single}`, category: "MCP" };
  }

  // Category-level aggregation for File / Shell / Search
  if (
    rawCategory === "Shell" ||
    /^(?:shell|bash|sh|zsh|terminal|run_command|run_shell_command|execute|exec)$/i.test(single) ||
    /^(?:shell|terminal|run|exec|bash|sh)\s*[:：]/i.test(single) ||
    /^(?:cd|git|pnpm|npm|yarn|ls|cat|rg|grep|find|curl|python3?|node|cargo)\s+/i.test(single)
  ) {
    return { label: "Shell", category: "Shell" };
  }

  if (
    rawCategory === "File" ||
    /^(?:file|read file|edit file|read_file|write_file|edit_file|view_file|replace_file_content|write_to_file|apply_patch|fs)$/i.test(
      single,
    ) ||
    /^(?:file|read|edit|write|view|open|inspect)(?:\s*[:：]|\s+)\S+/i.test(single) ||
    /^(?:\/|\.{1,2}\/|[a-zA-Z]:\\)\S+/.test(single)
  ) {
    return { label: "File", category: "File" };
  }

  if (
    rawCategory === "Search" ||
    /^(?:search|grep|grep_search|glob|find_by_name|list_dir|ripgrep)$/i.test(single) ||
    /^(?:grep|glob|find|search|list_dir)(?:\s*[:：]|\s+)\S+/i.test(single)
  ) {
    return { label: "Search", category: "Search" };
  }

  const label = single.length <= 44 ? single : `${single.slice(0, 43).trimEnd()}…`;
  return { label, category: rawCategory || "Other" };
}

function aggregateToolStats(
  stats: ObservatoryOverview["toolStats"] | undefined,
): AggregatedToolStat[] {
  if (!stats || stats.length === 0) return [];
  const buckets = new Map<
    string,
    { label: string; category: string; calls: number; errors: number; totalMs: number; maxDurationMs: number }
  >();

  for (const item of stats) {
    const { label, category } = canonicalizeObservatoryTool(item.toolName, item.category);
    const cur = buckets.get(label) ?? {
      label,
      category,
      calls: 0,
      errors: 0,
      totalMs: 0,
      maxDurationMs: 0,
    };
    const calls = Math.max(0, item.calls);
    cur.calls += calls;
    cur.errors += Math.max(0, item.errors);
    cur.totalMs += Math.max(0, item.avgDurationMs) * Math.max(1, calls);
    if (item.maxDurationMs > cur.maxDurationMs) {
      cur.maxDurationMs = item.maxDurationMs;
    }
    buckets.set(label, cur);
  }

  return [...buckets.entries()]
    .map(([key, b]) => ({
      key,
      label: b.label,
      category: b.category,
      calls: b.calls,
      errors: b.errors,
      avgDurationMs: b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0,
      maxDurationMs: b.maxDurationMs,
    }))
    .sort((a, b) => b.calls - a.calls || b.avgDurationMs - a.avgDurationMs);
}

export function ObservatoryView({
  hubUrl,
  overview,
  drafts,
  cronJobs,
  bots,
  theme = "light",
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenSession,
  onRefresh,
}: ObservatoryViewProps) {
  const confirm = useConfirm();
  // macDragRegionProps attaches data-tauri-drag-region ONLY on macOS Overlay titlebar (never on Windows).
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [subTab, setSubTab] = useState<ObservatorySubTab>("metrics");
  const [range, setRange] = useState<ObservatoryRangePreset>("all");
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [filteredOverview, setFilteredOverview] = useState<ObservatoryOverview | null>(null);
  const [loadingFiltered, setLoadingFiltered] = useState(false);

  const [latencyMode, setLatencyMode] = useState<LatencyMetricMode>("avg");
  const [showAllTools, setShowAllTools] = useState(false);

  const [compacting, setCompacting] = useState(false);
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [expandedCronPrompts, setExpandedCronPrompts] = useState<Record<string, boolean>>({});

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const isFiltered = range !== "all" || selectedBotId !== "";

  const loadFilteredOverview = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingFiltered(true);
      try {
        const res = await fetchObservatory(hubUrl, {
          range: range === "all" ? undefined : range,
          botId: selectedBotId || undefined,
          signal,
        });
        if (!signal?.aborted) {
          setFilteredOverview(res);
        }
      } catch (err) {
        if (!signal?.aborted) {
          toast.error(err instanceof Error ? err.message : "加载观测筛选数据失败");
        }
      } finally {
        if (!signal?.aborted) {
          setLoadingFiltered(false);
        }
      }
    },
    [hubUrl, range, selectedBotId],
  );

  useEffect(() => {
    if (!isFiltered) {
      setFilteredOverview(null);
      setLoadingFiltered(false);
      return;
    }
    const ctrl = new AbortController();
    void loadFilteredOverview(ctrl.signal);
    return () => ctrl.abort();
  }, [isFiltered, loadFilteredOverview]);

  const activeOverview = isFiltered ? (filteredOverview ?? overview) : overview;

  async function handleManualRefresh() {
    onRefresh();
    if (isFiltered) {
      await loadFilteredOverview();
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

  async function handleToggleCron(job: CronJobRecord) {
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      toast.success(job.enabled ? "已暂停定时任务" : "已启用定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换失败");
    }
  }

  async function handleRunCronNow(job: CronJobRecord) {
    setRunningCronId(job.id);
    try {
      const res = await hubFetch<{ ok?: boolean; sessionId?: string }>(
        hubUrl,
        `/api/v1/cron/${encodeURIComponent(job.id)}/run`,
        { method: "POST" },
      );
      toast.success(`已触发定时任务「${job.name}」立即执行`);
      onRefresh();
      if (res.sessionId && onOpenSession) {
        onOpenSession(res.sessionId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "手动触发失败");
    } finally {
      setRunningCronId(null);
    }
  }

  async function handleDeleteCron(job: CronJobRecord) {
    const ok = await confirm({
      title: `删除定时任务 "${job.name}"？`,
      description: "删除后将不再按计划自动调度执行。",
      detail: `${job.cronExpr} · ${describeCronExpression(job.cronExpr)}`,
      confirmLabel: "确认删除",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}`, { method: "DELETE" });
      toast.success("已删除定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  const aggregatedTools = useMemo(
    () => aggregateToolStats(activeOverview?.toolStats),
    [activeOverview?.toolStats],
  );
  const visibleTools = showAllTools ? aggregatedTools : aggregatedTools.slice(0, 10);

  // Outlier-resistant bar scaling: uses max(avgMs) in avg mode (or log scale when skewed >20x) so one outlier never flattens every other bar
  const barScale = useMemo(() => {
    const values = aggregatedTools
      .map((t) => (latencyMode === "avg" ? t.avgDurationMs : t.maxDurationMs))
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const maxVal = values.length > 0 ? values[values.length - 1]! : 1;
    const medianVal = values.length > 0 ? values[Math.floor(values.length / 2)]! : 1;
    const useLog = values.length >= 3 && maxVal / Math.max(1, medianVal) > 20;
    const maxLog = Math.log1p(maxVal);
    return {
      maxVal,
      useLog,
      toPct(ms: number): number {
        if (!Number.isFinite(ms) || ms <= 0) return 2;
        const ratio = useLog ? Math.log1p(ms) / Math.max(1e-6, maxLog) : ms / Math.max(1, maxVal);
        return Math.max(3, Math.min(100, Math.round(ratio * 100)));
      },
    };
  }, [aggregatedTools, latencyMode]);

  const safeCacheHitPct = activeOverview
    ? activeOverview.tokens.cacheHitRatio > 1
      ? computeCacheHitPercent(activeOverview.tokens.totalInput, activeOverview.tokens.totalCached)
      : Math.max(0, Math.min(100, Number((activeOverview.tokens.cacheHitRatio * 100).toFixed(1))))
    : 0;

  const proposedDraftCount = useMemo(
    () => drafts.filter((d) => d.status === "proposed").length,
    [drafts],
  );

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar 48px divider (PR-C-1, PR-A-P0-6) */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div
          {...dragProps}
          style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, height: "100%" }}
        >
          <Activity size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            style={{
              margin: 0,
              fontSize: "var(--font-size-md)",
              fontWeight: 650,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            运行观测与调度中心
          </h1>
          <div {...dragProps} style={{ flex: "1 1 0px", alignSelf: "stretch" }} />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            onClick={() => void handleCompactCold()}
            disabled={compacting}
          >
            <Archive size={13} />
            <span>{compacting ? "压实中..." : "压实 30 天冷数据"}</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-sm"
            onClick={() => void handleManualRefresh()}
            disabled={loadingFiltered}
          >
            <RefreshCw size={13} className={loadingFiltered ? "animate-spin" : ""} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      {/* 3 Sub-Tabs Strip: 运行观测 / 全局定时任务 / 知识自进化提案 (PR-C-6) */}
      <div
        style={{
          padding: "0 16px",
          borderBottom: "1px solid var(--border-hairline)",
          background: "var(--bg-canvas)",
          flexShrink: 0,
        }}
      >
        <Tabs.Root
          value={subTab}
          activationMode="manual"
          onValueChange={(v) => setSubTab(v as ObservatorySubTab)}
        >
          <div className="nous-scroll-tabs-wrap">
            <Tabs.List className="nous-scroll-tabs">
              {(
                [
                  { id: "metrics", label: "运行观测", icon: Activity, badge: null },
                  { id: "cron", label: `全局定时任务 (${cronJobs.length})`, icon: Clock, badge: null },
                  {
                    id: "drafts",
                    label: `知识自进化提案 (${drafts.length})`,
                    icon: Sparkles,
                    badge: proposedDraftCount > 0 ? `${proposedDraftCount} 待审` : null,
                  },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = subTab === item.id;
                return (
                  <Tabs.Trigger
                    key={item.id}
                    value={item.id}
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
                      <span className="ui-badge ui-badge-warn" style={{ padding: "1px 6px", fontSize: 10.5 }}>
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

      {/* Sub-Tab Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 24px 28px" }}>
        <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
          {subTab === "metrics" && (
            <>
              {/* Filter Bar: 24h / 7d / 30d / All + Per-Bot Filter */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div className="nous-segmented" role="radiogroup" aria-label="时间范围筛选">
                    {(
                      [
                        { id: "24h", label: "24h" },
                        { id: "7d", label: "7d" },
                        { id: "30d", label: "30d" },
                        { id: "all", label: "全部" },
                      ] as const
                    ).map((opt) => (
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

                  <select
                    aria-label="按 Bot 筛选观测数据"
                    className="ui-select"
                    style={{ width: 200, minHeight: 34 }}
                    value={selectedBotId}
                    onChange={(e) => setSelectedBotId(e.target.value)}
                  >
                    <option value="">全部 Bot</option>
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  直读 Hub SQLite · 零外部埋点
                  {loadingFiltered ? " · 正在更新..." : ""}
                </span>
              </div>

              {/* KPI Cards */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
                  gap: 12,
                  opacity: loadingFiltered ? 0.72 : 1,
                  transition: "opacity 140ms ease",
                }}
              >
                {[
                  {
                    label: "总输入 Token",
                    value: formatCompactNumber(activeOverview?.tokens.totalInput ?? 0),
                    sub: `输出 ${formatCompactNumber(activeOverview?.tokens.totalOutput ?? 0)}`,
                  },
                  {
                    label: "Prompt 缓存命中率",
                    value: `${safeCacheHitPct}%`,
                    sub: `缓存读取 ${formatCompactNumber(activeOverview?.tokens.totalCached ?? 0)}`,
                  },
                  {
                    label: "会话 / 任务总数",
                    value: `${activeOverview?.sessions.total ?? 0} / ${activeOverview?.jobs.total ?? 0}`,
                    sub: `在线节点 ${activeOverview?.nodes.filter((n) => n.status === "online").length ?? 0}/${activeOverview?.nodes.length ?? 0}`,
                  },
                  {
                    label: "知识提案队列",
                    value: `${activeOverview?.drafts.proposed ?? 0}`,
                    sub: `已应用 ${activeOverview?.drafts.applied ?? 0} · 已驳回 ${activeOverview?.drafts.rejected ?? 0}`,
                  },
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      padding: "14px 16px",
                      background: "var(--bg-surface)",
                    }}
                  >
                    <div style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>{kpi.label}</div>
                    <div className="mono" style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>
                      {kpi.value}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>{kpi.sub}</div>
                  </div>
                ))}
              </div>

              {/* Canonical Aggregated Tool Latency Chart (Top 10 + Expand All, 平均 / 峰值 segmented, outlier-safe bars, 2-row responsive) */}
              <section
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-md)",
                  padding: 16,
                  background: "var(--bg-surface)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    marginBottom: 14,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>
                      工具调用耗时分布 ({aggregatedTools.length})
                    </h2>
                    {barScale.useLog && (
                      <span
                        className="ui-badge"
                        title="检测到长尾极值（最大/中位数 > 20×），柱条已自动启用对数刻度以保持短耗时工具清晰可辨"
                      >
                        对数刻度
                      </span>
                    )}
                  </div>

                  <div className="nous-segmented" role="radiogroup" aria-label="工具耗时展示维度">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={latencyMode === "avg"}
                      className="nous-segmented-item"
                      data-active={latencyMode === "avg"}
                      onClick={() => setLatencyMode("avg")}
                    >
                      平均
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={latencyMode === "max"}
                      className="nous-segmented-item"
                      data-active={latencyMode === "max"}
                      onClick={() => setLatencyMode("max")}
                    >
                      峰值
                    </button>
                  </div>
                </div>

                {aggregatedTools.length === 0 ? (
                  <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                    当前筛选范围内尚无工具调用耗时记录。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 13 }}>
                    {visibleTools.map((t) => {
                      const primaryMs = latencyMode === "avg" ? t.avgDurationMs : t.maxDurationMs;
                      const primaryPct = barScale.toPct(primaryMs);
                      const avgHuman = formatDurationHuman(t.avgDurationMs);
                      const maxHuman = formatDurationHuman(t.maxDurationMs);

                      return (
                        <div
                          key={t.key}
                          data-testid="observatory-tool-row"
                          style={{ display: "flex", flexDirection: "column", gap: 5 }}
                        >
                          {/* Responsive 2-row header: wraps cleanly on 390px mobile so tool name NEVER squishes */}
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "4px 10px",
                              flexWrap: "wrap",
                              minWidth: 0,
                            }}
                          >
                            <div
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                minWidth: 0,
                                flex: "1 1 180px",
                              }}
                            >
                              <span
                                className="mono"
                                title={t.label}
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: 600,
                                  color: "var(--text-primary)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {t.label}
                              </span>
                            </div>

                            <span
                              className="mono"
                              style={{
                                fontSize: 11.5,
                                color: "var(--text-secondary)",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                flexWrap: "wrap",
                                flexShrink: 0,
                              }}
                            >
                              <span
                                style={{
                                  fontWeight: latencyMode === "avg" ? 650 : 400,
                                  color: latencyMode === "avg" ? "var(--text-primary)" : "var(--text-secondary)",
                                }}
                              >
                                avg {avgHuman}
                              </span>
                              <span style={{ color: "var(--text-faint)" }}>·</span>
                              <span
                                style={{
                                  fontWeight: latencyMode === "max" ? 650 : 400,
                                  color: latencyMode === "max" ? "var(--text-primary)" : "var(--text-secondary)",
                                }}
                              >
                                max {maxHuman}
                              </span>
                              <span style={{ color: "var(--text-faint)" }}>·</span>
                              <span>{t.calls}x</span>
                              {t.errors > 0 && (
                                <span className="ui-badge ui-badge-danger" style={{ padding: "1px 6px" }}>
                                  {t.errors} err
                                </span>
                              )}
                            </span>
                          </div>

                          {/* Full-width responsive SVG bar */}
                          <svg
                            width="100%"
                            height="10"
                            role="img"
                            aria-label={`${t.label} avg ${avgHuman} max ${maxHuman}`}
                            style={{ display: "block", width: "100%" }}
                          >
                            <rect x="0" y="0" width="100%" height="10" rx="4" fill="var(--bg-subtle)" />
                            <rect
                              x="0"
                              y="0"
                              width={`${primaryPct}%`}
                              height="10"
                              rx="4"
                              fill={latencyMode === "avg" ? "var(--accent-primary)" : "var(--accent-teal)"}
                            />
                          </svg>
                        </div>
                      );
                    })}

                    {aggregatedTools.length > 10 && (
                      <div style={{ display: "flex", justifyContent: "center", paddingTop: 4 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-sm"
                          onClick={() => setShowAllTools((v) => !v)}
                        >
                          {showAllTools ? (
                            <>
                              <ChevronUp size={13} />
                              <span>收起（仅显示 Top 10）</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown size={13} />
                              <span>展开全部 ({aggregatedTools.length} 项)</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          )}

          {subTab === "cron" && (
            <section
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: 16,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <Clock size={15} color="var(--accent-primary)" />
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>全局定时任务 ({cronJobs.length})</h2>
              </div>
              {cronJobs.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  暂无定时任务。可在任意 Bot 页面的“定时任务”子页中创建。
                </div>
              ) : (
                cronJobs.map((job) => {
                  const promptText = job.prompt ?? "";
                  const isLong = promptText.length > 120 || promptText.includes("\n");
                  const expanded = Boolean(expandedCronPrompts[job.id]);

                  return (
                    <div
                      key={job.id}
                      style={{
                        border: "1px solid var(--border-hairline)",
                        borderRadius: "var(--radius-md)",
                        padding: "10px 12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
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
                        <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 13 }}>{job.name}</strong>
                            {job.botId && (
                              <span className="ui-badge">{botById.get(job.botId)?.name ?? job.botId}</span>
                            )}
                            <span className="ui-badge ui-badge-accent">
                              {describeCronExpression(job.cronExpr)}
                            </span>
                            <span
                              className="ui-badge mono"
                              style={{
                                maxWidth: "100%",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}
                            >
                              {job.cronExpr} · {job.timezone || "UTC"}
                            </span>
                            <span className={`ui-badge ${job.enabled ? "ui-badge-ok" : ""}`}>
                              {job.enabled ? "已启用" : "已暂停"}
                            </span>
                          </div>
                          <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                            {job.lastRunAt ? `上次执行：${formatRelativeTime(job.lastRunAt)}` : "尚未执行"}
                          </div>
                        </div>

                        <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            disabled={runningCronId === job.id}
                            onClick={() => void handleRunCronNow(job)}
                            title="立即试跑此定时任务并自动进入会话"
                          >
                            <Rocket size={11} />
                            <span>{runningCronId === job.id ? "触发中..." : "试跑"}</span>
                          </button>
                          <button type="button" className="ui-btn ui-btn-xs" onClick={() => void handleToggleCron(job)}>
                            {job.enabled ? <Pause size={11} /> : <Play size={11} />}
                            <span>{job.enabled ? "暂停" : "启用"}</span>
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                            onClick={() => void handleDeleteCron(job)}
                            aria-label={`删除定时任务 ${job.name}`}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>

                      {promptText && (
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          <div
                            style={
                              !expanded && isLong
                                ? {
                                    display: "-webkit-box",
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: "vertical",
                                    overflow: "hidden",
                                    whiteSpace: "pre-wrap",
                                  }
                                : { whiteSpace: "pre-wrap", wordBreak: "break-word" }
                            }
                          >
                            {promptText}
                          </div>
                          {isLong && (
                            <button
                              type="button"
                              className="ui-btn ui-btn-ghost ui-btn-xs"
                              style={{ height: 20, padding: "0 4px", marginTop: 2 }}
                              onClick={() =>
                                setExpandedCronPrompts((prev) => ({ ...prev, [job.id]: !prev[job.id] }))
                              }
                            >
                              {expanded ? "收起" : "展开完整指令"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </section>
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
                  知识自进化提案记录 ({drafts.length})
                </h2>
              </div>
              {drafts.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  暂无提案。Agent 解决复杂问题输出 <code className="mono" style={{ fontSize: 12 }}>## Friction</code> 后将自动蒸馏至此。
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
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13.5 }}>{d.title}</strong>
                          <span className="ui-badge">{d.kind}</span>
                          {sourceBotLabel && (
                            <span className="ui-badge">
                              <Bot size={10} /> {sourceBotLabel}
                            </span>
                          )}
                          <span
                            className={`ui-badge ${d.status === "applied" ? "ui-badge-ok" : d.status === "proposed" ? "ui-badge-warn" : ""}`}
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
                        <MarkdownRenderer content={d.contentMd} eventId={`obs_draft_${d.id}`} theme={theme} />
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
