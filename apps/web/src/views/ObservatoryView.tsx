import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { toast } from "sonner";
import {
  deleteCostBudget,
  distillSessionTrajectory,
  fetchCostBudgetsStatus,
  fetchMemoryConsolidations,
  fetchObservatory,
  fetchObservatoryAnomalies,
  formatDraftReviewFeedback,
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
  type CostBudgetStatusResponse,
  type CronJobRecord,
  type DraftReviewResponse,
  type KnowledgeRevertResult,
  type MemoryConsolidationRunRecord,
  type MemoryConsolidationSummary,
  type MemoryGcResponse,
  type ObservatoryOverview,
  type ObservatoryRange,
  type ObservatoryRecentRun,
  type SessionSummary,
  type SkillDraftRecord,
} from "../lib/api.js";
import { macDragRegionProps } from "../lib/platform.js";
import {
  formatDurationHuman,
  formatRolloverBadge,
  formatTokenCompact,
} from "../lib/rollover-chains.js";
import "../styles/views-v2.css";
import "../styles/studios-craft3.css";
import { useConfirm } from "../components/ConfirmDialog.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";
import {
  buildObservatoryUsageCsv,
  estimateObservatoryUsdSpend,
  filterCronJobsByScope,
  formatRatioPercent,
  loadObservatoryPricingRates,
  resolveWindowHoursForRange,
  shouldSkipInitialObservatoryFetch,
  type ObservatoryPricingRates,
  type ObservatorySubTab,
  type ObservatoryWindowRange,
} from "./observatory/helpers.js";
import {
  ObservatorySubTabsList,
  ObservatoryTopBar,
} from "./observatory/ObservatoryHeaderKpis.js";
import {
  ObservatoryUsageTab,
  type ObservatoryUsageFormatters,
} from "./observatory/ObservatoryUsageTab.js";
import { ObservatoryAnomaliesTab } from "./observatory/ObservatoryAnomaliesTab.js";
import {
  ObservatoryCronTab,
  ObservatoryDraftsTab,
  ObservatoryFederationTab,
  ObservatoryMemoryConsolidationCard,
} from "./observatory/ObservatorySecondaryTabs.js";

export {
  AGENT_ANOMALY_KIND_META,
  DEFAULT_OBSERVATORY_PRICING_RATES,
  OBSERVATORY_CATEGORY_META,
  OBSERVATORY_PRICING_RATES_STORAGE_KEY,
  OBSERVATORY_RECENT_RUN_FILTERS,
  OBSERVATORY_TIME_RANGES,
  buildObservatoryUsageCsv,
  escapeCsvField,
  estimateObservatoryUsdSpend,
  filterCronJobsByScope,
  filterObservatoryRecentRuns,
  formatEstimatedUsd,
  formatObservatoryCronDisplay,
  getMemoryNoopRateBadgeMeta,
  loadObservatoryPricingRates,
  resolveObservatoryCostDisplay,
  safeNonNegFinite,
  saveObservatoryPricingRates,
  shouldSkipInitialObservatoryFetch,
  validateBudgetUsdInputs,
  type CronScopeFilter,
  type DailyChartMode,
  type ObservatoryCostDisplayMode,
  type ObservatoryCostDisplayResult,
  type ObservatoryCronDisplayMeta,
  type ObservatoryPricingRates,
  type ObservatoryRecentRunFilter,
  type ObservatoryWindowRange,
} from "./observatory/helpers.js";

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
  const [selectedBotId, setSelectedBotId] = useState<string>("");

  const [windowedOverviewState, setWindowedOverviewState] = useState<{
    range: ObservatoryWindowRange;
    data: ObservatoryOverview;
  } | null>(null);
  const [loadingWindow, setLoadingWindow] = useState(false);
  const [pricingRates, setPricingRates] = useState<ObservatoryPricingRates>(() =>
    loadObservatoryPricingRates(),
  );
  const fetchedForHubRef = useRef<{ hubUrl: string; fetched: boolean }>({
    hubUrl,
    fetched: false,
  });
  const overviewHydratedRef = useRef<boolean>(overview !== null);
  overviewHydratedRef.current = overview !== null;
  const hydratedRangeRef = useRef<ObservatoryRange | null>(overview?.filters?.range ?? null);
  hydratedRangeRef.current = overview?.filters?.range ?? null;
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
      if (overview && range === "7d" && overview.filters?.range === "7d") {
        setWindowedOverviewState((cur) => (cur && cur.range === "7d" ? null : cur));
      }
    }
  }, [overview, range]);

  useEffect(() => {
    if (fetchedForHubRef.current.hubUrl !== hubUrl) {
      fetchedForHubRef.current = { hubUrl, fetched: false };
      setWindowedOverviewState(null);
    }
    if (
      shouldSkipInitialObservatoryFetch({
        range,
        hasHydratedOverview: overviewHydratedRef.current,
        hasFetchedForCurrentHub: fetchedForHubRef.current.fetched,
        hydratedRange: hydratedRangeRef.current,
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

  const selectedBotName = useMemo(() => {
    if (!selectedBotId) return null;
    return (
      activeOverview?.byBot?.find((b) => b.botId === selectedBotId)?.name ??
      botById.get(selectedBotId)?.name ??
      selectedBotId
    );
  }, [selectedBotId, activeOverview?.byBot, botById]);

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

  const usageFormatters = useMemo<ObservatoryUsageFormatters>(
    () => ({
      formatRolloverBadge: (count) => formatRolloverBadge(count),
      formatTokenCompact: (n) => formatTokenCompact(n),
      formatDurationHuman: (ms) => formatDurationHuman(ms),
    }),
    [],
  );

  const budgetsErrorBanner = budgetsError ? (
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
        className="ui-btn ui-btn-subtle ui-btn-xs"
        onClick={() => void loadBudgets()}
      >
        重试
      </button>
    </div>
  ) : null;

  const consolidationsErrorBanner = consolidationsError ? (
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
        className="ui-btn ui-btn-subtle ui-btn-xs"
        onClick={() => void loadConsolidations()}
      >
        重试
      </button>
    </div>
  ) : null;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      <ObservatoryTopBar
        dragProps={dragProps}
        topBarLeftInset={topBarLeftInset}
        range={range}
        onChangeRange={setRange}
        loadingWindow={loadingWindow}
        onManualRefresh={() => void handleManualRefresh()}
      />

      {/* Sub-Tabs Strip */}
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
              <ObservatorySubTabsList
                subTab={subTab}
                usageLabel="用量与运行"
                openAnomalyCount={openAnomalyCount}
                anomalySummary={anomalySummary}
                recurringCronCount={recurringCrons.length}
                activeOnceWakeupCount={activeOnceWakeups.length}
                totalDraftCount={drafts.length}
                proposedDraftCount={proposedDraftCount}
              />
            </div>
          </Tabs.Root>
        </div>
      </div>

      {/* Sub-Tab Body */}
      <div className="v2-obs-scroll">
        <div className="v2-obs-container">
          {subTab === "usage" && (
            <ObservatoryUsageTab
              key={`${hubUrl}:${range}`}
              hubUrl={hubUrl}
              loadingWindow={loadingWindow}
              activeOverview={activeOverview}
              uncachedInput={uncachedInput}
              totalCached={totalCached}
              totalOutput={totalOutput}
              safeCacheHitPct={safeCacheHitPct}
              estimatedUsdSpend={estimatedUsdSpend}
              pricingRates={pricingRates}
              onPricingRatesSaved={setPricingRates}
              onExportUsageCsv={handleExportUsageCsv}
              bots={bots}
              sessions={sessions}
              selectedBotId={selectedBotId}
              selectedBotName={selectedBotName}
              onSelectBotId={setSelectedBotId}
              budgetStatus={budgetStatus}
              loadingBudgets={loadingBudgets}
              budgetsErrorSlot={budgetsErrorBanner}
              busyBudgetIds={busyBudgetIds}
              onReloadBudgets={loadBudgets}
              onToggleBudget={(id, enabled) => void handleToggleBudget(id, enabled)}
              onDeleteBudget={(id, label) => void handleDeleteBudget(id, label)}
              recentRunsTitle="最近任务运行记录"
              onOpenRunSession={openRunSession}
              categoryLatencyTitle="协议层通用工具类别延迟"
              activeJobsCount={activeJobsCount}
              proposedDraftCount={proposedDraftCount}
              compacting={compacting}
              onCompactCold={() => void handleCompactCold()}
              formatters={usageFormatters}
              memoryConsolidationSlot={
                !consolidationUnsupported ? (
                  <ObservatoryMemoryConsolidationCard
                    title="现态记忆整合 (Memory Consolidation)"
                    runGcLabel="执行记忆 GC (Run Memory GC)"
                    revertLabel="回滚 (Revert)"
                    consolidationSummary={consolidationSummary}
                    consolidationRuns={consolidationRuns}
                    loadingConsolidations={loadingConsolidations}
                    consolidationsErrorSlot={consolidationsErrorBanner}
                    runningMemoryGc={runningMemoryGc}
                    lastMemoryGcResult={lastMemoryGcResult}
                    revertingCommitSha={revertingCommitSha}
                    confirmRevertSha={confirmRevertSha}
                    onRunMemoryGc={(dryRun) => void handleRunMemoryGc(dryRun)}
                    onDismissGcResult={() => setLastMemoryGcResult(null)}
                    onRequestConfirmRevert={setConfirmRevertSha}
                    onConfirmRevertCommit={(sha) => void handleRevertConsolidationCommit(sha)}
                  />
                ) : null
              }
            />
          )}

          {subTab === "anomalies" && (
            <ObservatoryAnomaliesTab
              title="AgentOps 异常诊断 (Anomalies)"
              scanLabel="立即扫描 (Scan)"
              distillLabel="提炼防坑 Skill 草案 (Distill)"
              anomalies={anomalies}
              anomalySummary={anomalySummary}
              loadingAnomalies={loadingAnomalies}
              scanningAnomalies={scanningAnomalies}
              busyAnomalyId={busyAnomalyId}
              distillingAnomalyId={distillingAnomalyId}
              anomalyStatusFilter={anomalyStatusFilter}
              anomalySeverityFilter={anomalySeverityFilter}
              anomalyKindFilter={anomalyKindFilter}
              botById={botById}
              onChangeStatusFilter={setAnomalyStatusFilter}
              onChangeSeverityFilter={setAnomalySeverityFilter}
              onChangeKindFilter={setAnomalyKindFilter}
              onScanAnomalies={() => void handleScanAnomalies()}
              onAnomalyStatusChange={(id, status) => void handleAnomalyStatusChange(id, status)}
              onDistillAnomalyTrajectory={(item) => void handleDistillAnomalyTrajectory(item)}
              onOpenSession={onOpenSession}
              onOpenSessionWithTrace={onOpenSessionWithTrace}
            />
          )}

          {subTab === "cron" && (
            <ObservatoryCronTab
              hubUrl={hubUrl}
              cronJobs={cronJobs}
              bots={bots}
              sessions={sessions}
              onOpenSession={onOpenSession}
              onRefresh={onRefresh}
            />
          )}

          {subTab === "federation" && (
            <ObservatoryFederationTab
              hubUrl={hubUrl}
              onOpenSession={onOpenSession}
            />
          )}

          {subTab === "drafts" && (
            <ObservatoryDraftsTab
              drafts={drafts}
              botById={botById}
              busyDraftId={busyDraftId}
              onReviewDraft={(id, approve, scope) => void handleReviewDraft(id, approve, scope)}
              renderDraftMarkdown={(contentMd, eventId) => (
                <MarkdownRenderer content={contentMd} eventId={eventId} theme={theme} />
              )}
            />
          )}
        </div>
      </div>
    </div>
  );
}
