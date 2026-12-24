import { useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  Archive,
  Bot,
  Check,
  Clock,
  Globe,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  Trash2,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  formatDraftReviewFeedback,
  formatRelativeTime,
  hubFetch,
  type BotSummary,
  type CronJobRecord,
  type DraftReviewResponse,
  type ObservatoryOverview,
  type SkillDraftRecord,
} from "../lib/api.js";
import { computeCacheHitPercent } from "../lib/chat-stream.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { describeCronExpression } from "./BotHubView.js";

interface ObservatoryViewProps {
  hubUrl: string;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  bots: BotSummary[];
  onRefresh: () => void;
}

export function ObservatoryView({
  hubUrl,
  overview,
  drafts,
  cronJobs,
  bots,
  onRefresh,
}: ObservatoryViewProps) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [runningCronId, setRunningCronId] = useState<string | null>(null);
  const [expandedCronPrompts, setExpandedCronPrompts] = useState<Record<string, boolean>>({});
  const botById = new Map(bots.map((b) => [b.id, b]));

  async function handleReviewDraft(
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) {
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function handleCompactCold() {
    setBusy(true);
    try {
      const res = await hubFetch<{ compacted: number }>(hubUrl, "/api/v1/observatory/compact", {
        method: "POST",
        body: JSON.stringify({ olderThanDays: 30 }),
      });
      toast.success(`冷数据压实完成：压缩 ${res.compacted} 条历史 tool_result`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "压实失败");
    } finally {
      setBusy(false);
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
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(job.id)}/run`, {
        method: "POST",
      });
      toast.success(`已触发定时任务「${job.name}」立即执行`);
      onRefresh();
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

  const maxToolLatency = Math.max(1, ...(overview?.toolStats.map((t) => t.maxDurationMs) ?? [1]));
  const safeCacheHitPct = overview
    ? overview.tokens.cacheHitRatio > 1
      ? computeCacheHitPercent(overview.tokens.totalInput, overview.tokens.totalCached)
      : Math.max(0, Math.min(100, Number((overview.tokens.cacheHitRatio * 100).toFixed(1))))
    : 0;

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "22px 24px" }}>
      <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Header */}
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}
        >
          <div data-tauri-drag-region="">
            <h1 data-tauri-drag-region="" style={{ margin: 0, fontSize: 20, fontWeight: 650, display: "flex", alignItems: "center", gap: 8 }}>
              <Activity size={20} color="var(--accent-primary)" />
              <span>观测统计与全局定时任务</span>
            </h1>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
              直读 Hub SQLite 事件与任务表 · 零外部埋点 · Token 缓存命中率、工具耗时与 Cron 调度总览。
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="ui-btn ui-btn-sm" onClick={() => void handleCompactCold()} disabled={busy}>
              <Archive size={13} />
              <span>压实 30 天冷数据</span>
            </button>
            <button type="button" className="ui-btn ui-btn-sm" onClick={onRefresh}>
              <RefreshCw size={13} />
              <span>刷新</span>
            </button>
          </div>
        </div>

        {/* KPI Cards */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))", gap: 12 }}>
          {[
            {
              label: "总输入 Token",
              value: formatCompactNumber(overview?.tokens.totalInput ?? 0),
              sub: `输出 ${formatCompactNumber(overview?.tokens.totalOutput ?? 0)}`,
            },
            {
              label: "Prompt 缓存命中率",
              value: `${safeCacheHitPct}%`,
              sub: `缓存读取 ${formatCompactNumber(overview?.tokens.totalCached ?? 0)}`,
            },
            {
              label: "会话 / 任务总数",
              value: `${overview?.sessions.total ?? 0} / ${overview?.jobs.total ?? 0}`,
              sub: `在线节点 ${overview?.nodes.filter((n) => n.status === "online").length ?? 0}/${overview?.nodes.length ?? 0}`,
            },
            {
              label: "知识提案队列",
              value: `${overview?.drafts.proposed ?? 0}`,
              sub: `已应用 ${overview?.drafts.applied ?? 0} · 已驳回 ${overview?.drafts.rejected ?? 0}`,
            },
          ].map((kpi) => (
            <div
              key={kpi.label}
              style={{
                border: "1px solid var(--border-hairline)",
                borderRadius: 12,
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

        {/* Responsive 2-Row Tool Latency Chart — stays 100% readable at 430px mobile (P0-14) */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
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
            <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>工具调用耗时分布</h2>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 12, fontSize: 11.5, color: "var(--text-muted)" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 3,
                    background: "var(--accent-primary)",
                    display: "inline-block",
                  }}
                />
                平均耗时 (avg)
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 3,
                    background: "var(--accent-soft)",
                    border: "1px solid var(--accent-primary)",
                    display: "inline-block",
                  }}
                />
                峰值耗时 (max)
              </span>
            </div>
          </div>

          {!overview || overview.toolStats.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>尚无工具调用耗时记录。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {overview.toolStats.map((t) => {
                const avgPct = Math.max(3, Math.min(100, Math.round((t.avgDurationMs / maxToolLatency) * 100)));
                const maxPct = Math.max(avgPct, Math.min(100, Math.round((t.maxDurationMs / maxToolLatency) * 100)));
                const cleanLabel = t.toolName.replace(/\s+/g, " ").trim() || "Tool";

                return (
                  <div
                    key={t.toolName}
                    data-testid="observatory-tool-row"
                    style={{ display: "flex", flexDirection: "column", gap: 5 }}
                  >
                    {/* Row 1: Single-line truncated canonical name + avg/max/err/calls metrics */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <span
                        className="mono"
                        title={cleanLabel}
                        style={{
                          fontSize: 12.5,
                          fontWeight: 500,
                          color: "var(--text-primary)",
                          minWidth: 0,
                          flex: 1,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {cleanLabel}
                      </span>
                      <span
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-secondary)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          flexShrink: 0,
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span>avg {t.avgDurationMs}ms</span>
                        <span style={{ color: "var(--text-faint)" }}>·</span>
                        <span>max {t.maxDurationMs}ms</span>
                        <span style={{ color: "var(--text-faint)" }}>·</span>
                        <span>{t.calls}x</span>
                        {t.errors > 0 && (
                          <span className="ui-badge ui-badge-danger" style={{ padding: "1px 6px" }}>
                            {t.errors} err
                          </span>
                        )}
                      </span>
                    </div>

                    {/* Row 2: Full-width responsive dual-layer SVG bar */}
                    <svg
                      width="100%"
                      height="12"
                      role="img"
                      aria-label={`${cleanLabel} avg ${t.avgDurationMs}ms max ${t.maxDurationMs}ms`}
                      style={{ display: "block", width: "100%" }}
                    >
                      <rect x="0" y="0" width="100%" height="12" rx="4" fill="var(--bg-subtle)" />
                      <rect x="0" y="0" width={`${maxPct}%`} height="12" rx="4" fill="var(--accent-soft)" />
                      <rect x="0" y="0" width={`${avgPct}%`} height="12" rx="4" fill="var(--accent-primary)" />
                    </svg>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Global Cron Jobs Overview */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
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
                    borderRadius: 10,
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
                        title="立即试跑此定时任务"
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
                        className="ui-btn ui-btn-danger ui-btn-xs"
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

        {/* Knowledge Drafts History */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 16,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>知识自进化提案记录 ({drafts.length})</h2>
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

              return (
                <div
                  key={d.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 10,
                    padding: 12,
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13 }}>{d.title}</strong>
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
                    </div>
                    {d.status === "proposed" && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {isScopedKnowledgeDraft ? (
                          <>
                            <button
                              type="button"
                              className="ui-btn ui-btn-primary ui-btn-xs"
                              disabled={busy}
                              onClick={() => void handleReviewDraft(d.id, true, "bot")}
                            >
                              <Check size={12} /> 批准归入该 Bot 私有库
                            </button>
                            <button
                              type="button"
                              className="ui-btn ui-btn-xs"
                              disabled={busy}
                              onClick={() => void handleReviewDraft(d.id, true, "global")}
                            >
                              <Globe size={12} /> 提升为全局
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ui-btn ui-btn-primary ui-btn-xs"
                            disabled={busy}
                            onClick={() => void handleReviewDraft(d.id, true)}
                          >
                            <Check size={12} /> 批准提交
                          </button>
                        )}
                        <button
                          type="button"
                          className="ui-btn ui-btn-danger ui-btn-xs"
                          disabled={busy}
                          onClick={() => void handleReviewDraft(d.id, false)}
                        >
                          <X size={12} /> 驳回
                        </button>
                      </div>
                    )}
                  </div>
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      padding: 10,
                      borderRadius: 8,
                      background: "var(--bg-code)",
                      fontSize: 12,
                      overflowX: "auto",
                      whiteSpace: "pre-wrap",
                    }}
                  >
                    {d.contentMd}
                  </pre>
                </div>
              );
            })
          )}
        </section>
      </div>
    </div>
  );
}
