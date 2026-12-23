import { useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  Archive,
  Check,
  Clock,
  Play,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  formatCompactNumber,
  hubFetch,
  type BotSummary,
  type CronJobRecord,
  type ObservatoryOverview,
  type SkillDraftRecord,
} from "../lib/api.js";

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
  const [busy, setBusy] = useState(false);
  const botById = new Map(bots.map((b) => [b.id, b]));

  async function handleReviewDraft(draftId: string, approve: boolean) {
    setBusy(true);
    try {
      const res = await hubFetch<{ status: string; commitOid?: string; error?: string }>(
        hubUrl,
        `/api/v1/drafts/${encodeURIComponent(draftId)}/review`,
        {
          method: "POST",
          body: JSON.stringify({ approve }),
        },
      );
      toast.success(
        approve
          ? res.commitOid
            ? `提案已批准并提交知识仓 (${res.commitOid.slice(0, 7)})`
            : `提案状态：${res.status}`
          : "已驳回提案",
      );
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

  async function handleDeleteCron(jobId: string) {
    if (!window.confirm("确定删除此定时任务？")) return;
    try {
      await hubFetch(hubUrl, `/api/v1/cron/${encodeURIComponent(jobId)}`, { method: "DELETE" });
      toast.success("已删除定时任务");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  const maxToolLatency = Math.max(1, ...(overview?.toolStats.map((t) => t.maxDurationMs) ?? [1]));

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 960, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 650, display: "flex", alignItems: "center", gap: 8 }}>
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
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 12 }}>
          {[
            {
              label: "总输入 Token",
              value: formatCompactNumber(overview?.tokens.totalInput ?? 0),
              sub: `输出 ${formatCompactNumber(overview?.tokens.totalOutput ?? 0)}`,
            },
            {
              label: "Prompt 缓存命中率",
              value: `${((overview?.tokens.cacheHitRatio ?? 0) * 100).toFixed(1)}%`,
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

        {/* Tool Latency */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 16,
            background: "var(--bg-surface)",
          }}
        >
          <h2 style={{ margin: "0 0 12px", fontSize: 14, fontWeight: 650 }}>工具调用耗时分布</h2>
          {!overview || overview.toolStats.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>尚无工具调用耗时记录。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {overview.toolStats.map((t) => {
                const avgPct = Math.max(4, Math.round((t.avgDurationMs / maxToolLatency) * 100));
                const maxPct = Math.max(4, Math.round((t.maxDurationMs / maxToolLatency) * 100));
                return (
                  <div
                    key={t.toolName}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "180px minmax(0,1fr) 150px",
                      gap: 12,
                      alignItems: "center",
                    }}
                  >
                    <span className="mono" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {t.toolName}
                    </span>
                    <svg width="100%" height="16" role="img" aria-label={`${t.toolName} latency`}>
                      <rect x="0" y="2" width="100%" height="12" rx="4" fill="var(--bg-subtle)" />
                      <rect x="0" y="2" width={`${maxPct}%`} height="12" rx="4" fill="var(--accent-soft)" />
                      <rect x="0" y="2" width={`${avgPct}%`} height="12" rx="4" fill="var(--accent-primary)" />
                    </svg>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--text-secondary)", textAlign: "right" }}>
                      avg {t.avgDurationMs}ms · max {t.maxDurationMs}ms ({t.calls}x)
                    </span>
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
            cronJobs.map((job) => (
              <div
                key={job.id}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 12px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{job.name}</strong>
                    {job.botId && <span className="ui-badge">{botById.get(job.botId)?.name ?? job.botId}</span>}
                    <span className="ui-badge mono">
                      {job.cronExpr} · {job.timezone || "UTC"}
                    </span>
                    <span className={`ui-badge ${job.enabled ? "ui-badge-ok" : ""}`}>
                      {job.enabled ? "已启用" : "已暂停"}
                    </span>
                  </div>
                  {job.prompt && (
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>{job.prompt}</div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button type="button" className="ui-btn ui-btn-xs" onClick={() => void handleToggleCron(job)}>
                    <Play size={11} />
                    <span>{job.enabled ? "暂停" : "启用"}</span>
                  </button>
                  <button type="button" className="ui-btn ui-btn-danger ui-btn-xs" onClick={() => void handleDeleteCron(job.id)}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))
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
            drafts.map((d) => (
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
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>{d.title}</strong>
                    <span className="ui-badge">{d.kind}</span>
                    <span
                      className={`ui-badge ${d.status === "applied" ? "ui-badge-ok" : d.status === "proposed" ? "ui-badge-warn" : ""}`}
                    >
                      {d.status}
                    </span>
                  </div>
                  {d.status === "proposed" && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={busy}
                        onClick={() => void handleReviewDraft(d.id, true)}
                      >
                        <Check size={12} /> 批准提交
                      </button>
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
            ))
          )}
        </section>
      </div>
    </div>
  );
}
