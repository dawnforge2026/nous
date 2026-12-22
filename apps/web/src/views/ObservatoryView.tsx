import { useState } from "react";
import {
  Activity,
  Archive,
  Check,
  Cpu,
  RefreshCw,
  X,
} from "lucide-react";
import {
  hubFetch,
  type ObservatoryOverview,
  type SkillDraftRecord,
} from "../lib/api.js";

interface ObservatoryViewProps {
  hubUrl: string;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  onRefresh: () => void;
}

export function ObservatoryView({
  hubUrl,
  overview,
  drafts,
  onRefresh,
}: ObservatoryViewProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleReviewDraft(draftId: string, approve: boolean) {
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubFetch<{ status: string; commitOid?: string; error?: string }>(
        hubUrl,
        `/api/v1/drafts/${encodeURIComponent(draftId)}/review`,
        {
          method: "POST",
          body: JSON.stringify({ approve }),
        },
      );
      setNotice(
        approve
          ? res.commitOid
            ? `Draft ${draftId} 已通过校验并提交至独立知识仓 (${res.commitOid.slice(0, 8)})`
            : `Draft ${draftId}: ${res.status} ${res.error ?? ""}`
          : `Draft ${draftId} 已拒绝`,
      );
      onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompactCold() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubFetch<{ compacted: number }>(hubUrl, "/api/v1/observatory/compact", {
        method: "POST",
        body: JSON.stringify({ olderThanDays: 30 }),
      });
      setNotice(`30 天冷数据压实完成：压缩 ${res.compacted} 条历史 tool_result 事件。`);
      onRefresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const maxToolLatency = Math.max(
    1,
    ...(overview?.toolStats.map((t) => t.maxDurationMs) ?? [1]),
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* KPI Summary Bar (Zero External Scrapers — Direct SQLite Read) */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Total Input Tokens</div>
          <div className="kpi-value">
            {(overview?.tokens.totalInput ?? 0).toLocaleString()}
          </div>
          <div className="kpi-sub">
            Output: {(overview?.tokens.totalOutput ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Prompt Cache Hit Rate</div>
          <div className="kpi-value">
            {((overview?.tokens.cacheHitRatio ?? 0) * 100).toFixed(1)}%
          </div>
          <div className="kpi-sub">
            Cached: {(overview?.tokens.totalCached ?? 0).toLocaleString()} tokens
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Sessions / Jobs</div>
          <div className="kpi-value">
            {overview?.sessions.total ?? 0} / {overview?.jobs.total ?? 0}
          </div>
          <div className="kpi-sub">
            Nodes online: {overview?.nodes.filter((n) => n.status === "online").length ?? 0}
          </div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Knowledge Proposals</div>
          <div className="kpi-value">{overview?.drafts.proposed ?? 0}</div>
          <div className="kpi-sub">
            Applied: {overview?.drafts.applied ?? 0} · Rejected: {overview?.drafts.rejected ?? 0}
          </div>
        </div>
      </div>

      {notice && <div className="tag ok">{notice}</div>}

      {/* Tool Latency Breakdown (Native SVG Bar Visualization) */}
      <div className="panel">
        <div className="panel-header">
          <div className="row-flex">
            <Activity size={15} />
            <h2 className="panel-title">Tool Latency Breakdown (Direct Hub SQLite Events)</h2>
          </div>
          <div className="row-flex">
            <button className="btn btn-sm" onClick={() => void handleCompactCold()} disabled={busy}>
              <Archive size={13} /> Compact 30d Cold Results
            </button>
            <button className="btn btn-sm" onClick={onRefresh}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
        </div>
        <div className="panel-body">
          {!overview || overview.toolStats.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>
              尚无工具调用耗时记录。运行会话后此处自动展示按工具分组的平均/峰值延迟。
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {overview.toolStats.map((t) => {
                const avgPct = Math.max(4, Math.round((t.avgDurationMs / maxToolLatency) * 100));
                const maxPct = Math.max(4, Math.round((t.maxDurationMs / maxToolLatency) * 100));
                return (
                  <div key={t.toolName} style={{ display: "grid", gridTemplateColumns: "180px minmax(0,1fr) 150px", gap: 12, alignItems: "center" }}>
                    <span className="mono" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {t.toolName}
                    </span>
                    <svg width="100%" height="18" role="img" aria-label={`${t.toolName} latency`}>
                      <rect x="0" y="3" width="100%" height="12" rx="4" fill="var(--bg-surface-hover)" />
                      <rect x="0" y="3" width={`${maxPct}%`} height="12" rx="4" fill="var(--accent-primary-soft)" />
                      <rect x="0" y="3" width={`${avgPct}%`} height="12" rx="4" fill="var(--accent-primary)" />
                    </svg>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--text-secondary)", textAlign: "right" }}>
                      avg {t.avgDurationMs}ms · max {t.maxDurationMs}ms ({t.calls}x)
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Multi-Machine Node Capabilities Matrix */}
      <div className="panel">
        <div className="panel-header">
          <div className="row-flex">
            <Cpu size={15} />
            <h2 className="panel-title">Cross-Platform Node Matrix (macOS · Windows · Linux)</h2>
          </div>
        </div>
        <div className="panel-body" style={{ padding: 0, overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                <th>Node</th>
                <th>OS / Arch</th>
                <th>Status</th>
                <th>ACP Providers</th>
                <th>OS Sandbox</th>
                <th>herdr-core</th>
                <th>agent-browser</th>
              </tr>
            </thead>
            <tbody>
              {(overview?.nodes ?? []).map((n) => (
                <tr key={n.id}>
                  <td className="mono" style={{ fontWeight: 500 }}>
                    {n.name} <span style={{ color: "var(--text-muted)" }}>({n.id})</span>
                  </td>
                  <td className="mono">
                    {n.platform} / {n.arch}
                  </td>
                  <td>
                    <span className={`tag ${n.status === "online" ? "ok" : "warn"}`}>{n.status}</span>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {n.capabilities.acpProviders.join(", ") || "—"}
                  </td>
                  <td className="mono">{n.capabilities.osSandbox}</td>
                  <td>{n.capabilities.herdrCore ? "✓" : "—"}</td>
                  <td>{n.capabilities.agentBrowser ? "✓" : "—"}</td>
                </tr>
              ))}
              {(!overview || overview.nodes.length === 0) && (
                <tr>
                  <td colSpan={7} style={{ color: "var(--text-muted)" }}>
                    暂无已注册节点。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Knowledge Self-Evolution (skill_drafts) Approval Queue */}
      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Knowledge Self-Evolution Queue (`skill_drafts`)</h2>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {drafts.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>
              暂无待审批知识提案。任务产出 `## Friction` 后将自动蒸馏到此队列。
            </p>
          ) : (
            drafts.map((d) => (
              <div key={d.id} className="msg-block">
                <div className="row-flex" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                  <div className="row-flex">
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {d.title}
                    </span>
                    <span className="tag">{d.kind}</span>
                    <span className={`tag ${d.status === "applied" ? "ok" : d.status === "proposed" ? "warn" : ""}`}>
                      {d.status}
                    </span>
                  </div>
                  {d.status === "proposed" && (
                    <div className="row-flex">
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleReviewDraft(d.id, true)}
                        disabled={busy}
                      >
                        <Check size={13} /> Approve & Commit
                      </button>
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={() => void handleReviewDraft(d.id, false)}
                        disabled={busy}
                      >
                        <X size={13} /> Reject
                      </button>
                    </div>
                  )}
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 10,
                    background: "var(--bg-code)",
                    borderRadius: 6,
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
        </div>
      </div>
    </div>
  );
}
