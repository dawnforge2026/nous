import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlarmClock, Clock, Play, RefreshCw, Trash2 } from "lucide-react";
import {
  deleteCronJob,
  fetchSessionWakeups,
  triggerCronJobNow,
  type CronJobRecord,
  type SessionSummary,
} from "../../lib/api.js";
import {
  formatLocalDateTimeCompact,
  formatWakeupCountdown,
} from "../../lib/rollover-chains.js";

export interface InspectorSchedulePaneProps {
  active: boolean;
  hubUrl: string;
  session: SessionSummary | null;
  cronEventTick?: number;
  onRefresh?: () => void;
}

export function serializeWakeupJobsSignature(jobs: readonly CronJobRecord[]): string {
  return JSON.stringify(
    jobs.map((j) => [
      j.id,
      j.name,
      j.scheduleMode,
      j.enabled,
      j.runAt ?? null,
      j.firedAt ?? null,
      j.sessionId ?? null,
      j.prompt ?? "",
      j.createdAt,
    ]),
  );
}

export function InspectorSchedulePane({
  active,
  hubUrl,
  session,
  cronEventTick = 0,
  onRefresh,
}: InspectorSchedulePaneProps) {
  const [jobs, setJobs] = useState<CronJobRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [expandedPromptIds, setExpandedPromptIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const loadedSessionIdRef = useRef<string | null>(null);
  const jobsSigRef = useRef<string>("");

  const loadJobs = useCallback(
    async (opts?: { signal?: AbortSignal; background?: boolean }) => {
      if (!session) {
        loadedSessionIdRef.current = null;
        jobsSigRef.current = "";
        setJobs([]);
        setHasLoadedOnce(false);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const isInitialForSession = loadedSessionIdRef.current !== session.id;
      const isBackground = opts?.background ?? !isInitialForSession;
      if (isBackground && !isInitialForSession) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await fetchSessionWakeups(hubUrl, session.id, {
          includeRolloverChain: true,
          signal: opts?.signal,
        });
        if (opts?.signal?.aborted) return;
        const sorted = [...res.jobs].sort((a, b) => {
          const aTime = a.runAt ?? Number.MAX_SAFE_INTEGER;
          const bTime = b.runAt ?? Number.MAX_SAFE_INTEGER;
          return aTime - bTime || b.createdAt - a.createdAt;
        });
        const nextSig = serializeWakeupJobsSignature(sorted);
        loadedSessionIdRef.current = session.id;
        setHasLoadedOnce(true);
        if (nextSig !== jobsSigRef.current) {
          jobsSigRef.current = nextSig;
          setJobs(sorted);
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "加载当前会话定时唤醒失败");
      } finally {
        if (!opts?.signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [hubUrl, session?.id],
  );

  useEffect(() => {
    if (!session) {
      loadedSessionIdRef.current = null;
      jobsSigRef.current = "";
      setJobs([]);
      setHasLoadedOnce(false);
      setError(null);
      return;
    }
    if (loadedSessionIdRef.current !== null && loadedSessionIdRef.current !== session.id) {
      loadedSessionIdRef.current = null;
      jobsSigRef.current = "";
      setJobs([]);
      setHasLoadedOnce(false);
      setError(null);
    }
  }, [session?.id]);

  useEffect(() => {
    if (!active || !session) return;
    const ctrl = new AbortController();
    const isBackground = loadedSessionIdRef.current === session.id;
    void loadJobs({ signal: ctrl.signal, background: isBackground });
    return () => ctrl.abort();
  }, [active, session?.id, cronEventTick, loadJobs]);

  useEffect(() => {
    if (!active || jobs.length === 0) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active, jobs.length]);

  const handleTriggerNow = async (job: CronJobRecord) => {
    if (busyJobId) return;
    setBusyJobId(job.id);
    try {
      await triggerCronJobNow(hubUrl, job.id);
      toast.success(`已立即触发唤醒「${job.name}」`);
      await loadJobs({ background: true });
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "立即触发失败");
    } finally {
      setBusyJobId(null);
    }
  };

  const handleCancel = async (job: CronJobRecord) => {
    if (busyJobId) return;
    setBusyJobId(job.id);
    try {
      await deleteCronJob(hubUrl, job.id);
      toast.success(`已取消定时唤醒「${job.name}」`);
      await loadJobs({ background: true });
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消唤醒失败");
    } finally {
      setBusyJobId(null);
    }
  };

  if (!active) return null;

  if (!session) {
    return (
      <div style={{ padding: 20, fontSize: 13, color: "var(--text-muted)", lineHeight: 1.65 }}>
        请先打开一个会话，以查看该会话及其滚新链上的定时唤醒任务。
      </div>
    );
  }

  return (
    <div
      data-testid="inspector-schedule-pane"
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: 14,
        display: "flex",
        flexDirection: "column",
        gap: 12,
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
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <AlarmClock size={14} color="#0284c7" />
          <strong style={{ fontSize: 13 }}>当前会话定时 / 唤醒 ({jobs.length})</strong>
        </div>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={loading || refreshing}
          onClick={() => void loadJobs({ background: hasLoadedOnce })}
          title="刷新当前会话定时唤醒"
        >
          <RefreshCw size={12} className={loading || refreshing ? "animate-spin" : ""} />
          <span>刷新</span>
        </button>
      </div>

      {error && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--status-danger-bg)",
            color: "var(--status-danger)",
            fontSize: 12,
          }}
        >
          {error}
        </div>
      )}

      {!hasLoadedOnce && loading && jobs.length === 0 ? (
        <div data-testid="inspector-schedule-skeleton" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="nous-skeleton" style={{ height: 76 }} />
          <div className="nous-skeleton" style={{ height: 76 }} />
        </div>
      ) : jobs.length === 0 ? (
        <div
          style={{
            padding: "24px 16px",
            borderRadius: 10,
            border: "1px dashed var(--border-strong)",
            textAlign: "center",
            color: "var(--text-muted)",
            fontSize: 12.5,
            lineHeight: 1.6,
          }}
        >
          <Clock size={18} style={{ margin: "0 auto 6px", opacity: 0.65 }} />
          <div>当前会话暂无待触发的定时唤醒。</div>
          <div style={{ fontSize: 11.5, marginTop: 4 }}>
            当 Agent 通过 <span className="mono">nous_schedule_wakeup</span> 预约延迟自唤醒时，将在此实时显示倒计时与快捷操作。
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {jobs.map((job) => {
            const isOnce = job.scheduleMode === "once";
            const isActiveOnce = isOnce && job.enabled && !job.firedAt;
            const promptText = job.prompt ?? "";
            const isLong = promptText.length > 140 || promptText.includes("\n");
            const expanded = Boolean(expandedPromptIds[job.id]);
            const fromPriorSegment = Boolean(job.sessionId && job.sessionId !== session.id);

            return (
              <div
                key={job.id}
                data-testid="inspector-wakeup-card"
                style={{
                  border: `1px solid ${
                    isActiveOnce
                      ? "color-mix(in srgb, #0ea5e9 34%, var(--border-hairline))"
                      : "var(--border-hairline)"
                  }`,
                  borderRadius: 10,
                  padding: "10px 12px",
                  background: isActiveOnce
                    ? "color-mix(in srgb, #0ea5e9 6%, var(--bg-sidebar))"
                    : "var(--bg-sidebar)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 12.5, wordBreak: "break-word" }}>
                        {job.name}
                      </strong>
                      {isActiveOnce && job.runAt && (
                        <span className="ui-badge ui-badge-info mono" style={{ fontSize: 10.5 }}>
                          {formatWakeupCountdown(job.runAt, nowMs)}
                        </span>
                      )}
                      {isOnce && job.firedAt && (
                        <span className="ui-badge" style={{ fontSize: 10.5 }}>
                          已触发
                        </span>
                      )}
                      {isOnce && !job.firedAt && !job.enabled && (
                        <span className="ui-badge" style={{ fontSize: 10.5 }}>
                          已取消
                        </span>
                      )}
                      {fromPriorSegment && (
                        <span className="ui-badge mono" style={{ fontSize: 10 }}>
                          继承自前序滚新段
                        </span>
                      )}
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontSize: 11,
                        color: "var(--text-muted)",
                        marginTop: 4,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      {isOnce && job.runAt ? (
                        <span>目标时间：{formatLocalDateTimeCompact(job.runAt)}</span>
                      ) : (
                        <span>
                          {job.cronExpr} · {job.timezone || "UTC"}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {promptText && (
                  <div
                    style={{
                      padding: "6px 8px",
                      borderRadius: 6,
                      background: "var(--bg-surface)",
                      border: "1px solid var(--border-hairline)",
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                      lineHeight: 1.5,
                    }}
                  >
                    <div
                      style={
                        !expanded && isLong
                          ? {
                              display: "-webkit-box",
                              WebkitLineClamp: 3,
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
                        style={{ height: 18, padding: "0 4px", marginTop: 2, fontSize: 11 }}
                        onClick={() =>
                          setExpandedPromptIds((prev) => ({ ...prev, [job.id]: !prev[job.id] }))
                        }
                      >
                        {expanded ? "收起" : "展开完整唤醒指令"}
                      </button>
                    )}
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    data-testid="inspector-wakeup-trigger-btn"
                    className="ui-btn ui-btn-primary ui-btn-xs"
                    disabled={busyJobId === job.id}
                    onClick={() => void handleTriggerNow(job)}
                  >
                    <Play size={11} />
                    <span>{busyJobId === job.id ? "执行中..." : "立即触发"}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="inspector-wakeup-cancel-btn"
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    disabled={busyJobId === job.id}
                    onClick={() => void handleCancel(job)}
                  >
                    <Trash2 size={11} />
                    <span>取消</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
