import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import {
  fetchCronJobRuns,
  hubFetch,
  previewCronScheduleApi,
  retryJobRun,
  type BotSummary,
  type CronJobRecord,
  type CronRunHistoryItem,
  type CronSchedulePreview,
  type SessionSummary,
} from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  formatDurationHuman,
  formatLocalDateTimeCompact,
  formatRelativeTime,
  sanitizeSessionTitle,
} from "../lib/rollover-chains.js";
import { describeCronExpression } from "../views/BotHubView.js";
import { useConfirm } from "./ConfirmDialog.js";

export type CronStudioScopeFilter = "recurring" | "once" | "all";

export interface CronPresetOption {
  id: string;
  label: string;
  expr: string | null;
}

export const CRON_STUDIO_PRESETS: readonly CronPresetOption[] = [
  { id: "workdays_0930", label: "工作日 09:30", expr: "30 9 * * 1-5" },
  { id: "daily_0900", label: "每日 09:00", expr: "0 9 * * *" },
  { id: "friday_1800", label: "每周五 18:00", expr: "0 18 * * 5" },
  { id: "hourly", label: "每小时整点", expr: "0 * * * *" },
  { id: "every_15m", label: "每 15 分钟", expr: "*/15 * * * *" },
  { id: "custom", label: "自定义 Cron", expr: null },
];

export const CRON_STUDIO_TIMEZONES: readonly string[] = [
  "Asia/Shanghai",
  "UTC",
  "America/Los_Angeles",
  "America/New_York",
  "Europe/London",
  "Asia/Tokyo",
  "Asia/Singapore",
];

export function formatCronPreviewTimestamp(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function getCronRunStateMeta(state: string): {
  label: string;
  badgeClass: string;
  dotColor: string;
  retryable: boolean;
} {
  if (state === "succeeded") {
    return {
      label: "成功",
      badgeClass: "ui-badge-ok",
      dotColor: "var(--status-ok, #16a34a)",
      retryable: false,
    };
  }
  if (state === "failed" || state === "stalled" || state === "interrupted_unknown") {
    return {
      label: state === "stalled" ? "停滞" : state === "interrupted_unknown" ? "中断" : "失败",
      badgeClass: "ui-badge-danger",
      dotColor: "var(--status-danger, #dc2626)",
      retryable: true,
    };
  }
  if (state === "cancelled") {
    return {
      label: "已取消",
      badgeClass: "ui-badge-warn",
      dotColor: "var(--status-warn, #d97706)",
      retryable: true,
    };
  }
  return {
    label: state === "queued" ? "排队中" : "运行中",
    badgeClass: "ui-badge-accent",
    dotColor: "var(--accent-primary, #2563eb)",
    retryable: false,
  };
}

export interface CronEditorFormState {
  name: string;
  botId: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  enabled: boolean;
}

export function buildCronSavePayload(form: CronEditorFormState, isEdit: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: form.name.trim(),
    cronExpr: form.cronExpr.trim(),
    timezone: form.timezone.trim() || "UTC",
    prompt: form.prompt.trim(),
    enabled: form.enabled,
    ...(form.botId.trim() ? { botId: form.botId.trim() } : {}),
  };
  if (!isEdit) {
    base.mode = "recurring";
    base.kind = "turn";
  }
  return base;
}

export interface CronStudioPanelProps {
  hubUrl: string;
  cronJobs: CronJobRecord[];
  bots: BotSummary[];
  sessions?: SessionSummary[];
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
  /** Optional initial scope filter (defaults to "recurring"). */
  initialScope?: CronStudioScopeFilter;
  /** Optional initial modal state for deterministic SSR/unit tests. */
  initialEditorOpen?: boolean;
  /** Optional initial preview payload for deterministic SSR/unit tests. */
  initialPreview?: CronSchedulePreview | null;
  /** Optional initial expanded cron IDs & preloaded runs for deterministic tests. */
  initialExpandedRunIds?: string[];
  initialRunsByCronId?: Record<string, CronRunHistoryItem[]>;
}

function filterJobs(jobs: readonly CronJobRecord[], scope: CronStudioScopeFilter): CronJobRecord[] {
  if (scope === "recurring") {
    return jobs.filter((j) => j.scheduleMode !== "once");
  }
  if (scope === "once") {
    return jobs.filter((j) => j.scheduleMode === "once" && j.enabled && !j.firedAt);
  }
  return jobs.filter((j) => j.scheduleMode !== "once" || (j.enabled && !j.firedAt));
}

function formatCronRowMeta(job: CronJobRecord): {
  isOnce: boolean;
  scheduleBadge: string;
  specBadge: string | null;
  statusLabel: string;
  statusBadgeClass: string;
} {
  const isOnce = job.scheduleMode === "once";
  if (isOnce) {
    return {
      isOnce: true,
      scheduleBadge: job.runAt
        ? `一次性唤醒 · ${formatLocalDateTimeCompact(job.runAt)}`
        : "一次性唤醒",
      specBadge: null,
      statusLabel: job.firedAt ? "已触发" : job.enabled ? "待触发" : "已取消",
      statusBadgeClass: job.firedAt ? "" : job.enabled ? "ui-badge-info" : "",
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

export function CronStudioPanel({
  hubUrl,
  cronJobs,
  bots,
  sessions,
  onOpenSession,
  onRefresh,
  initialScope = "recurring",
  initialEditorOpen = false,
  initialPreview = null,
  initialExpandedRunIds,
  initialRunsByCronId,
}: CronStudioPanelProps) {
  const confirm = useConfirm();
  const nameIme = useImeCompositionGuard();
  const promptIme = useImeCompositionGuard();
  const exprInputRef = useRef<HTMLInputElement | null>(null);

  const [scopeFilter, setScopeFilter] = useState<CronStudioScopeFilter>(initialScope);
  const [runningCronIds, setRunningCronIds] = useState<Record<string, boolean>>({});
  const [togglingCronIds, setTogglingCronIds] = useState<Record<string, boolean>>({});
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});

  // Run history drawer state
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>(() => {
    const map: Record<string, boolean> = {};
    for (const id of initialExpandedRunIds ?? []) map[id] = true;
    return map;
  });
  const [runsByCronId, setRunsByCronId] = useState<Record<string, CronRunHistoryItem[]>>(
    () => initialRunsByCronId ?? {},
  );
  const [loadingRunsByCronId, setLoadingRunsByCronId] = useState<Record<string, boolean>>({});
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  // Create / Edit modal state
  const [editorOpen, setEditorOpen] = useState(initialEditorOpen);
  const [editingCronId, setEditingCronId] = useState<string | null>(null);
  const [form, setForm] = useState<CronEditorFormState>(() => ({
    name: "",
    botId: bots[0]?.id ?? "",
    cronExpr: "30 9 * * 1-5",
    timezone: "Asia/Shanghai",
    prompt: "",
    enabled: true,
  }));
  const [savingCron, setSavingCron] = useState(false);

  // Live next-5 preview state (tracks exact expr|timezone key so stale previews never bypass validation)
  const [preview, setPreview] = useState<CronSchedulePreview | null>(initialPreview);
  const [previewForKey, setPreviewForKey] = useState<string>(() =>
    initialPreview ? `${form.cronExpr.trim()}|${form.timezone}` : "",
  );
  const [previewLoading, setPreviewLoading] = useState(false);

  const currentPreviewKey = `${form.cronExpr.trim()}|${form.timezone}`;
  const previewIsFresh = previewForKey === currentPreviewKey;
  const previewReady = Boolean(preview && preview.valid && previewIsFresh && !previewLoading);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const sessionById = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);

  const recurringCrons = useMemo(() => filterJobs(cronJobs, "recurring"), [cronJobs]);
  const activeOnceWakeups = useMemo(() => filterJobs(cronJobs, "once"), [cronJobs]);
  const filteredCronJobs = useMemo(() => filterJobs(cronJobs, scopeFilter), [cronJobs, scopeFilter]);

  const timezoneOptions = useMemo(() => {
    const set = new Set<string>(CRON_STUDIO_TIMEZONES);
    if (form.timezone.trim()) set.add(form.timezone.trim());
    return [...set];
  }, [form.timezone]);

  const activePresetId = useMemo(() => {
    const cleanExpr = form.cronExpr.trim();
    const matched = CRON_STUDIO_PRESETS.find((p) => p.expr !== null && p.expr === cleanExpr);
    return matched ? matched.id : "custom";
  }, [form.cronExpr]);

  // Debounced live fetch to GET /api/v1/cron/preview whenever modal is open & expr/timezone changes
  useEffect(() => {
    if (!editorOpen) return;
    const expr = form.cronExpr.trim();
    const reqKey = `${expr}|${form.timezone}`;
    if (!expr) {
      setPreview({
        valid: false,
        error: "请输入 5 位 Cron 表达式（分 时 日 月 周）",
        timezone: form.timezone || "UTC",
        nextRunAtMs: [],
        nextRunIso: [],
      });
      setPreviewForKey(reqKey);
      setPreviewLoading(false);
      return;
    }

    const ctrl = new AbortController();
    setPreview((prev) => (previewForKey === reqKey ? prev : null));
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      void previewCronScheduleApi(hubUrl, {
        expr,
        timezone: form.timezone,
        count: 5,
        signal: ctrl.signal,
      })
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setPreview(res);
            setPreviewForKey(reqKey);
            setPreviewLoading(false);
          }
        })
        .catch((err) => {
          if (!ctrl.signal.aborted) {
            setPreview({
              valid: false,
              error: err instanceof Error ? err.message : "预览计算失败",
              timezone: form.timezone || "UTC",
              nextRunAtMs: [],
              nextRunIso: [],
            });
            setPreviewForKey(reqKey);
            setPreviewLoading(false);
          }
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorOpen, form.cronExpr, form.timezone, hubUrl]);

  const loadCronRuns = useCallback(
    async (cronJobId: string) => {
      setLoadingRunsByCronId((prev) => ({ ...prev, [cronJobId]: true }));
      try {
        const res = await fetchCronJobRuns(hubUrl, cronJobId, { limit: 20 });
        setRunsByCronId((prev) => ({ ...prev, [cronJobId]: res.runs ?? [] }));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "加载运行历史失败");
      } finally {
        setLoadingRunsByCronId((prev) => ({ ...prev, [cronJobId]: false }));
      }
    },
    [hubUrl],
  );

  function toggleHistoryDrawer(cronJobId: string) {
    const nextOpen = !expandedHistory[cronJobId];
    setExpandedHistory((prev) => ({ ...prev, [cronJobId]: nextOpen }));
    if (nextOpen) {
      void loadCronRuns(cronJobId);
    }
  }

  function openCreateModal() {
    setEditingCronId(null);
    setPreview(null);
    setPreviewForKey("");
    setForm({
      name: "",
      botId: bots[0]?.id ?? "",
      cronExpr: "30 9 * * 1-5",
      timezone: "Asia/Shanghai",
      prompt: "",
      enabled: true,
    });
    setEditorOpen(true);
  }

  function openEditModal(job: CronJobRecord) {
    setEditingCronId(job.id);
    setPreview(null);
    setPreviewForKey("");
    setForm({
      name: job.name,
      botId: job.botId ?? "",
      cronExpr: job.cronExpr,
      timezone: job.timezone || "UTC",
      prompt: job.prompt ?? "",
      enabled: job.enabled,
    });
    setEditorOpen(true);
  }

  async function handleSaveCron() {
    if (savingCron) return;
    if (!form.name.trim()) {
      toast.error("请输入定时任务名称");
      return;
    }
    if (!form.cronExpr.trim()) {
      toast.error("请输入 5 位 Cron 表达式");
      return;
    }
    if (previewLoading || !previewIsFresh) {
      toast.error("正在校验 Cron 表达式，请稍候");
      return;
    }
    if (!preview || !preview.valid) {
      toast.error(preview?.error || "Cron 表达式无效");
      return;
    }
    if (!form.prompt.trim()) {
      toast.error("请输入执行指令 Prompt");
      return;
    }

    setSavingCron(true);
    try {
      const isEdit = Boolean(editingCronId);
      const payload = buildCronSavePayload(form, isEdit);
      if (isEdit && editingCronId) {
        await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(editingCronId)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        toast.success(`已更新定时任务「${form.name.trim()}」`);
      } else {
        await hubFetch(hubUrl, "/api/v1/cron", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast.success(`已创建定时任务「${form.name.trim()}」`);
      }
      setEditorOpen(false);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存定时任务失败");
    } finally {
      setSavingCron(false);
    }
  }

  async function handleToggleCron(job: CronJobRecord) {
    if (togglingCronIds[job.id]) return;
    setTogglingCronIds((prev) => ({ ...prev, [job.id]: true }));
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !job.enabled }),
      });
      toast.success(job.enabled ? "已暂停定时任务" : "已启用定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换失败");
    } finally {
      setTogglingCronIds((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function handleRunCronNow(job: CronJobRecord) {
    if (runningCronIds[job.id]) return;
    setRunningCronIds((prev) => ({ ...prev, [job.id]: true }));
    try {
      const res = await hubFetch<{ ok?: boolean; sessionId?: string }>(
        hubUrl,
        `/api/v1/cron/${encodeURIComponent(job.id)}/run`,
        { method: "POST" },
      );
      toast.success(`已触发定时任务「${job.name}」立即执行`);
      onRefresh();
      if (expandedHistory[job.id]) {
        void loadCronRuns(job.id);
      }
      if (res.sessionId && onOpenSession) {
        onOpenSession(res.sessionId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "手动触发失败");
    } finally {
      setRunningCronIds((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function handleDeleteCron(job: CronJobRecord) {
    const display = formatCronRowMeta(job);
    const ok = await confirm({
      title:
        job.scheduleMode === "once"
          ? `取消定时唤醒 "${job.name}"？`
          : `删除定时任务 "${job.name}"？`,
      description:
        job.scheduleMode === "once"
          ? "取消后该一次性唤醒不会再自动触发。"
          : "删除后将不再按计划自动调度执行。",
      detail: display.specBadge
        ? `${display.specBadge} · ${display.scheduleBadge}`
        : display.scheduleBadge,
      confirmLabel: job.scheduleMode === "once" ? "确认取消" : "确认删除",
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

  async function handleRetryRun(cronJobId: string, run: CronRunHistoryItem) {
    setRetryingJobId(run.jobId);
    try {
      const res = await retryJobRun(hubUrl, run.jobId);
      toast.success("已重新触发该定时任务");
      onRefresh();
      void loadCronRuns(cronJobId);
      if (res.sessionId && onOpenSession) {
        onOpenSession(res.sessionId);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重试失败");
    } finally {
      setRetryingJobId((cur) => (cur === run.jobId ? null : cur));
    }
  }

  return (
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
      {/* Header row with scope segmented control + Create Cron CTA */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <Clock size={15} color="var(--accent-primary)" />
          <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>
            {scopeFilter === "once"
              ? `一次性定时唤醒 (${activeOnceWakeups.length})`
              : scopeFilter === "all"
                ? `全部定时调度 (${filteredCronJobs.length})`
                : `Bot 周期定时任务 (${recurringCrons.length})`}
          </h2>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="nous-segmented" role="group" aria-label="定时任务类型筛选">
            <button
              type="button"
              data-testid="obs-cron-filter-recurring"
              className="nous-segmented-item"
              data-active={scopeFilter === "recurring"}
              onClick={() => setScopeFilter("recurring")}
            >
              周期定时 ({recurringCrons.length})
            </button>
            <button
              type="button"
              data-testid="obs-cron-filter-once"
              className="nous-segmented-item"
              data-active={scopeFilter === "once"}
              onClick={() => setScopeFilter("once")}
            >
              一次性唤醒 ({activeOnceWakeups.length})
            </button>
            <button
              type="button"
              data-testid="obs-cron-filter-all"
              className="nous-segmented-item"
              data-active={scopeFilter === "all"}
              onClick={() => setScopeFilter("all")}
            >
              全部 ({recurringCrons.length + activeOnceWakeups.length})
            </button>
          </div>

          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            data-testid="cron-create-button"
            onClick={openCreateModal}
          >
            <Plus size={13} />
            <span>新建定时任务</span>
          </button>
        </div>
      </div>

      {filteredCronJobs.length === 0 ? (
        <div
          style={{
            padding: "18px 14px",
            borderRadius: "var(--radius-sm)",
            border: "1px dashed var(--border-hairline)",
            background: "var(--bg-subtle)",
            fontSize: 13,
            color: "var(--text-muted)",
          }}
        >
          {scopeFilter === "once"
            ? "当前暂无待触发的一次性定时唤醒。"
            : "暂无周期定时任务。点击右上角「+ 新建定时任务」使用可视化 Cron 编排器创建并实时预览未来 5 次触发时间。"}
        </div>
      ) : (
        filteredCronJobs.map((job) => {
          const promptText = job.prompt ?? "";
          const isLong = promptText.length > 120 || promptText.includes("\n");
          const expanded = Boolean(expandedPrompts[job.id]);
          const display = formatCronRowMeta(job);
          const linkedSession = job.sessionId ? sessionById.get(job.sessionId) : undefined;
          const historyOpen = Boolean(expandedHistory[job.id]);
          const runs = runsByCronId[job.id];
          const loadingRuns = Boolean(loadingRunsByCronId[job.id]);
          const latestRun = runs?.[0];

          return (
            <div
              key={job.id}
              data-testid="observatory-cron-row"
              data-schedule-mode={display.isOnce ? "once" : "recurring"}
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: "var(--radius-md)",
                padding: "10px 12px",
                background: "var(--bg-canvas)",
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
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      flexWrap: "wrap",
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>{job.name}</strong>
                    {job.botId && (
                      <span className="ui-badge">
                        {botById.get(job.botId)?.name ?? job.botId}
                      </span>
                    )}
                    <span
                      className={`ui-badge ${display.isOnce ? "ui-badge-info" : "ui-badge-accent"}`}
                    >
                      {display.scheduleBadge}
                    </span>
                    {display.specBadge && (
                      <span
                        className="ui-badge mono"
                        style={{
                          maxWidth: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {display.specBadge}
                      </span>
                    )}
                    <span className={`ui-badge ${display.statusBadgeClass}`}>
                      {display.statusLabel}
                    </span>
                    {latestRun && (
                      <span
                        className={`ui-badge ${getCronRunStateMeta(latestRun.state).badgeClass}`}
                        title={`最近一次运行状态：${latestRun.state}`}
                      >
                        最近：{getCronRunStateMeta(latestRun.state).label}
                      </span>
                    )}
                    {runs && runs.length > 0 && (
                      <span
                        aria-label="近期运行状态迷你图"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          padding: "2px 6px",
                          borderRadius: 999,
                          background: "var(--bg-subtle)",
                          border: "1px solid var(--border-hairline)",
                        }}
                      >
                        {runs
                          .slice(0, 8)
                          .reverse()
                          .map((r) => {
                            const meta = getCronRunStateMeta(r.state);
                            return (
                              <span
                                key={r.jobId}
                                title={`${meta.label} · ${formatLocalDateTimeCompact(r.createdAt)}`}
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: "50%",
                                  background: meta.dotColor,
                                  display: "inline-block",
                                }}
                              />
                            );
                          })}
                      </span>
                    )}
                    {job.sessionId && (
                      <button
                        type="button"
                        className="ui-badge mono"
                        style={{
                          border: "none",
                          cursor: onOpenSession ? "pointer" : "default",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                        }}
                        onClick={() => onOpenSession?.(job.sessionId!)}
                        title={`跳转到目标会话 ${job.sessionId}`}
                      >
                        <span>
                          {linkedSession?.title
                            ? `会话：${sanitizeSessionTitle(linkedSession.title, 24)}`
                            : job.sessionId}
                        </span>
                        {onOpenSession && <ArrowUpRight size={10} />}
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 3 }}>
                    {display.isOnce
                      ? job.firedAt
                        ? `触发于：${formatRelativeTime(job.firedAt)}`
                        : `创建于：${formatRelativeTime(job.createdAt)}`
                      : job.lastRunAt
                        ? `上次执行：${formatRelativeTime(job.lastRunAt)}`
                        : "尚未执行"}
                  </div>
                </div>

                <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`ui-btn ui-btn-xs ${historyOpen ? "ui-btn-primary" : ""}`}
                    data-testid={`cron-history-toggle-${job.id}`}
                    onClick={() => toggleHistoryDrawer(job.id)}
                  >
                    {historyOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    <History size={11} />
                    <span>运行历史</span>
                  </button>
                  {!display.isOnce && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      data-testid={`cron-edit-button-${job.id}`}
                      onClick={() => openEditModal(job)}
                    >
                      <Pencil size={11} />
                      <span>编辑</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    disabled={Boolean(runningCronIds[job.id])}
                    onClick={() => void handleRunCronNow(job)}
                    title={display.isOnce ? "立即唤醒目标会话" : "立即试跑此定时任务并自动进入会话"}
                  >
                    <Rocket size={11} />
                    <span>
                      {runningCronIds[job.id]
                        ? "触发中..."
                        : display.isOnce
                          ? "立即触发"
                          : "试跑"}
                    </span>
                  </button>
                  {!display.isOnce && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      disabled={Boolean(togglingCronIds[job.id])}
                      onClick={() => void handleToggleCron(job)}
                    >
                      {job.enabled ? <Pause size={11} /> : <Play size={11} />}
                      <span>{job.enabled ? "暂停" : "启用"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    onClick={() => void handleDeleteCron(job)}
                    aria-label={
                      display.isOnce ? `取消定时唤醒 ${job.name}` : `删除定时任务 ${job.name}`
                    }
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
                        setExpandedPrompts((prev) => ({
                          ...prev,
                          [job.id]: !prev[job.id],
                        }))
                      }
                    >
                      {expanded ? "收起" : "展开完整指令"}
                    </button>
                  )}
                </div>
              )}

              {/* Expandable Per-Cron Execution History Timeline */}
              {historyOpen && (
                <div
                  data-testid="cron-run-history"
                  style={{
                    marginTop: 2,
                    padding: "10px 12px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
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
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                      <History size={13} color="var(--accent-primary)" />
                      <span>执行历史时间线</span>
                      {runs && <span className="ui-badge mono">{runs.length}</span>}
                    </div>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={loadingRuns}
                      onClick={() => void loadCronRuns(job.id)}
                    >
                      <RefreshCw size={11} className={loadingRuns ? "animate-spin" : ""} />
                      <span>刷新</span>
                    </button>
                  </div>

                  {loadingRuns && !runs ? (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      正在加载该定时任务的执行历史...
                    </div>
                  ) : !runs || runs.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      暂无运行记录。可点击上方「试跑」立即触发一次，或等待下一次计划调度。
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {runs.map((run) => {
                        const meta = getCronRunStateMeta(run.state);
                        const isRetrying = retryingJobId === run.jobId;
                        return (
                          <div
                            key={run.jobId}
                            data-testid="cron-run-card"
                            style={{
                              border: "1px solid var(--border-hairline)",
                              borderRadius: "var(--radius-sm)",
                              padding: "8px 10px",
                              background: "var(--bg-surface)",
                              display: "flex",
                              flexDirection: "column",
                              gap: 5,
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
                                  gap: 7,
                                  flexWrap: "wrap",
                                  fontSize: 12,
                                }}
                              >
                                <span
                                  style={{
                                    width: 7,
                                    height: 7,
                                    borderRadius: "50%",
                                    background: meta.dotColor,
                                    display: "inline-block",
                                  }}
                                />
                                <span className={`ui-badge mono ${meta.badgeClass}`}>
                                  {run.state}
                                </span>
                                <span className="mono" style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                                  {formatLocalDateTimeCompact(run.createdAt)}
                                </span>
                                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                  ({formatRelativeTime(run.createdAt)})
                                </span>
                                <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                                  {run.durationMs !== null
                                    ? formatDurationHuman(run.durationMs)
                                    : "运行中"}
                                </span>
                              </div>

                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                {onOpenSession && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-ghost ui-btn-xs"
                                    data-testid="cron-run-open-session-btn"
                                    onClick={() => onOpenSession(run.sessionId)}
                                  >
                                    <span>打开会话</span>
                                    <ArrowUpRight size={11} />
                                  </button>
                                )}
                                {meta.retryable && (
                                  <button
                                    type="button"
                                    className="ui-btn ui-btn-xs"
                                    data-testid="cron-run-retry-btn"
                                    disabled={isRetrying}
                                    onClick={() => void handleRetryRun(job.id, run)}
                                  >
                                    <RotateCcw size={11} />
                                    <span>{isRetrying ? "重试中..." : "重试"}</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            {run.errorText && (
                              <div
                                className="mono"
                                title={run.errorText}
                                style={{
                                  fontSize: 11.5,
                                  color: "var(--status-danger)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {run.errorText}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}

      {/* Visual Cron Schedule Studio Create / Edit Modal */}
      <Dialog.Root
        open={editorOpen}
        onOpenChange={(next) => {
          if (!next && savingCron) return;
          setEditorOpen(next);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" />
          <Dialog.Content
            data-testid="cron-editor-modal"
            className="radix-content"
            style={{
              width: "min(660px, calc(100vw - 24px))",
              maxHeight: "calc(100vh - 48px)",
              display: "flex",
              flexDirection: "column",
              gap: 14,
              overflowY: "auto",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div>
                <Dialog.Title
                  style={{
                    margin: 0,
                    fontSize: 16,
                    fontWeight: 650,
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                  }}
                >
                  <CalendarClock size={16} color="var(--accent-primary)" />
                  <span>{editingCronId ? "编辑周期定时任务" : "新建周期定时任务"}</span>
                </Dialog.Title>
                <Dialog.Description style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                  选择常用频率预设或输入 5 位 Cron 表达式，实时校验并预览未来 5 次准确触发时间。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  aria-label="关闭"
                  disabled={savingCron}
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>

            {/* Quick Presets */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>常用频率预设</label>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {CRON_STUDIO_PRESETS.map((preset) => {
                  const active = activePresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`cron-preset-${preset.id}`}
                      className={`ui-btn ui-btn-xs ${active ? "ui-btn-primary" : ""}`}
                      onClick={() => {
                        if (preset.expr !== null) {
                          setForm((prev) => ({ ...prev, cronExpr: preset.expr! }));
                        } else {
                          exprInputRef.current?.focus();
                        }
                      }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Name + Target Bot */}
            <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 10 }}>
              <div>
                <label
                  htmlFor="cron-editor-name-input"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  任务名称
                </label>
                <input
                  id="cron-editor-name-input"
                  data-testid="cron-editor-name-input"
                  className="ui-input"
                  placeholder="例如 工作日晨会简报"
                  value={form.name}
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                  {...nameIme.compositionProps}
                />
              </div>

              <div>
                <label
                  htmlFor="cron-editor-bot-select"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  执行 Bot
                </label>
                <select
                  id="cron-editor-bot-select"
                  data-testid="cron-editor-bot-select"
                  className="ui-select"
                  value={form.botId}
                  onChange={(e) => setForm((prev) => ({ ...prev, botId: e.target.value }))}
                >
                  {bots.length === 0 ? (
                    <option value="">（无可用 Bot）</option>
                  ) : !form.botId ? (
                    <option value="">（未指定 Bot）</option>
                  ) : null}
                  {form.botId && !bots.some((b) => b.id === form.botId) && (
                    <option value={form.botId}>已删除 Bot ({form.botId})</option>
                  )}
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Cron Expression + IANA Timezone */}
            <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 10 }}>
              <div>
                <label
                  htmlFor="cron-editor-expr-input"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  Cron 表达式 (分 时 日 月 周)
                </label>
                <input
                  ref={exprInputRef}
                  id="cron-editor-expr-input"
                  data-testid="cron-editor-expr-input"
                  className="ui-input mono"
                  placeholder="30 9 * * 1-5"
                  value={form.cronExpr}
                  onChange={(e) => setForm((prev) => ({ ...prev, cronExpr: e.target.value }))}
                />
              </div>

              <div>
                <label
                  htmlFor="cron-editor-timezone-select"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  IANA 时区
                </label>
                <select
                  id="cron-editor-timezone-select"
                  data-testid="cron-editor-timezone-select"
                  className="ui-select mono"
                  value={form.timezone}
                  onChange={(e) => setForm((prev) => ({ ...prev, timezone: e.target.value }))}
                >
                  {timezoneOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Live Next-5 Fire Times Preview */}
            <div
              data-testid="cron-preview-times"
              style={{
                padding: "10px 12px",
                borderRadius: "var(--radius-sm)",
                border: `1px solid ${
                  preview && !preview.valid ? "var(--status-danger)" : "var(--border-hairline)"
                }`,
                background: "var(--bg-subtle)",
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
                  gap: 8,
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {preview?.valid ? (
                    <CheckCircle2 size={13} color="var(--status-ok, #16a34a)" />
                  ) : preview && !preview.valid ? (
                    <AlertCircle size={13} color="var(--status-danger)" />
                  ) : (
                    <Clock size={13} color="var(--accent-primary)" />
                  )}
                  <span>未来 5 次触发时间预览 ({form.timezone || "UTC"})</span>
                </span>
                <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                  {describeCronExpression(form.cronExpr)}
                </span>
              </div>

              {previewLoading && !preview ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>正在计算触发时间...</div>
              ) : preview && !preview.valid ? (
                <div style={{ fontSize: 12, color: "var(--status-danger)" }}>
                  {preview.error || "无效的 Cron 表达式"}
                </div>
              ) : preview && preview.nextRunAtMs.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {preview.nextRunAtMs.map((ms, idx) => (
                    <div
                      key={`${ms}-${idx}`}
                      className="mono"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        fontSize: 11.5,
                        color: "var(--text-secondary)",
                      }}
                    >
                      <span>
                        #{idx + 1} · {formatCronPreviewTimestamp(ms, preview.timezone)}
                      </span>
                      <span style={{ color: "var(--text-muted)", fontSize: 10.5 }}>
                        {preview.nextRunIso[idx]}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  输入有效 Cron 表达式后自动展示未来 5 次计划触发时间。
                </div>
              )}
            </div>

            {/* Prompt Multiline Editor */}
            <div>
              <label
                htmlFor="cron-editor-prompt-input"
                style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
              >
                执行指令 (Prompt)
              </label>
              <textarea
                id="cron-editor-prompt-input"
                data-testid="cron-editor-prompt-input"
                className="ui-textarea"
                rows={4}
                placeholder="描述每次触发时希望 Bot 执行的具体检查或汇总任务..."
                value={form.prompt}
                onChange={(e) => setForm((prev) => ({ ...prev, prompt: e.target.value }))}
                {...promptIme.compositionProps}
              />
            </div>

            {/* Enable Toggle + Footer Buttons */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                paddingTop: 6,
                borderTop: "1px solid var(--border-hairline)",
                flexWrap: "wrap",
              }}
            >
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12.5,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  data-testid="cron-editor-enabled-toggle"
                  checked={form.enabled}
                  onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))}
                />
                <span>{form.enabled ? "创建/保存后立即启用调度" : "保存为暂停状态"}</span>
              </label>

              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Dialog.Close asChild>
                  <button type="button" className="ui-btn ui-btn-ghost ui-btn-sm" disabled={savingCron}>
                    取消
                  </button>
                </Dialog.Close>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  data-testid="cron-editor-save-btn"
                  disabled={
                    savingCron ||
                    previewLoading ||
                    !previewReady ||
                    !form.name.trim() ||
                    !form.prompt.trim() ||
                    !form.cronExpr.trim()
                  }
                  onClick={() => void handleSaveCron()}
                >
                  <span>{savingCron ? "保存中..." : editingCronId ? "保存修改" : "创建定时任务"}</span>
                </button>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
