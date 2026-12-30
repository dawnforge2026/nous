import type { ReactNode } from "react";
import {
  Bot,
  Check,
  Globe,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  BotSummary,
  CronJobRecord,
  MemoryConsolidationRunRecord,
  MemoryConsolidationSummary,
  MemoryGcResponse,
  SessionSummary,
  SkillDraftRecord,
} from "../../lib/api.js";
import { formatRelativeTime } from "../../lib/rollover-chains.js";
import { CronStudioPanel } from "../../components/CronStudioPanel.js";
import { FederationDashboardPanel } from "../../components/FederationDashboardPanel.js";
import {
  formatConsolidationOpsSummary,
  getConsolidationStatusMeta,
  getMemoryNoopRateBadgeMeta,
} from "./helpers.js";

export interface ObservatoryMemoryConsolidationCardProps {
  title?: string;
  runGcLabel?: string;
  revertLabel?: string;
  consolidationSummary: MemoryConsolidationSummary | null;
  consolidationRuns: MemoryConsolidationRunRecord[];
  loadingConsolidations: boolean;
  consolidationsErrorSlot: ReactNode;
  runningMemoryGc: boolean;
  lastMemoryGcResult: MemoryGcResponse | null;
  revertingCommitSha: string | null;
  confirmRevertSha: string | null;
  onRunMemoryGc: (dryRun: boolean) => void;
  onDismissGcResult: () => void;
  onRequestConfirmRevert: (sha: string | null) => void;
  onConfirmRevertCommit: (sha: string) => void;
}

export function ObservatoryMemoryConsolidationCard({
  title = "现态记忆整合 (Memory Consolidation)",
  runGcLabel = "执行记忆 GC (Run Memory GC)",
  revertLabel = "回滚 (Revert)",
  consolidationSummary,
  consolidationRuns,
  loadingConsolidations,
  consolidationsErrorSlot,
  runningMemoryGc,
  lastMemoryGcResult,
  revertingCommitSha,
  confirmRevertSha,
  onRunMemoryGc,
  onDismissGcResult,
  onRequestConfirmRevert,
  onConfirmRevertCommit,
}: ObservatoryMemoryConsolidationCardProps) {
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
          <h2 className="v2-obs-card-title">{title}</h2>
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
            onClick={() => onRunMemoryGc(true)}
            disabled={runningMemoryGc}
            title="只读预检过期卡片、陈旧未命中卡片与可晋升 Pitfall 候选"
          >
            <span>预检 GC</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-subtle ui-btn-sm"
            data-testid="observatory-memory-gc-btn"
            onClick={() => onRunMemoryGc(false)}
            disabled={runningMemoryGc}
          >
            <Trash2 size={12} />
            <span>{runningMemoryGc ? "执行中..." : runGcLabel}</span>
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
            onClick={onDismissGcResult}
            aria-label="关闭 GC 摘要"
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* Recent Consolidation Runs Table */}
      {consolidationsErrorSlot}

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
                                onClick={() => onConfirmRevertCommit(run.commitOid!)}
                              >
                                <span>{isReverting ? "回滚中..." : "确认回滚"}</span>
                              </button>
                              <button
                                type="button"
                                className="ui-btn ui-btn-ghost ui-btn-xs"
                                disabled={isReverting}
                                onClick={() => onRequestConfirmRevert(null)}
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
                              onClick={() => onRequestConfirmRevert(run.commitOid!)}
                              title={`回滚提交 ${shortSha}`}
                            >
                              <RotateCcw size={11} />
                              <span>{isReverting ? "回滚中..." : revertLabel}</span>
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
}

export interface ObservatoryDraftsTabProps {
  drafts: SkillDraftRecord[];
  botById: ReadonlyMap<string, BotSummary>;
  busyDraftId: string | null;
  onReviewDraft: (draftId: string, approve: boolean, scope?: "bot" | "global") => void;
  renderDraftMarkdown: (contentMd: string, eventId: string) => ReactNode;
}

export function ObservatoryDraftsTab({
  drafts,
  botById,
  busyDraftId,
  onReviewDraft,
  renderDraftMarkdown,
}: ObservatoryDraftsTabProps) {
  return (
    <section className="v2-obs-card" style={{ gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
        <Sparkles size={15} color="var(--accent-primary)" />
        <h2 className="v2-obs-card-title">知识提案 ({drafts.length})</h2>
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
                background: "var(--bg-canvas)",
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
                          onClick={() => onReviewDraft(d.id, true, "bot")}
                        >
                          <Check size={12} /> 批准归入该 Bot 私有库
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-subtle ui-btn-xs"
                          disabled={isThisDraftBusy}
                          onClick={() => onReviewDraft(d.id, true, "global")}
                        >
                          <Globe size={12} /> 提升为全局
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={isThisDraftBusy}
                        onClick={() => onReviewDraft(d.id, true)}
                      >
                        <Check size={12} /> 批准提交
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                      disabled={isThisDraftBusy}
                      onClick={() => onReviewDraft(d.id, false)}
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
                {renderDraftMarkdown(d.contentMd, `obs_draft_${d.id}`)}
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}

export interface ObservatoryCronTabProps {
  hubUrl: string;
  cronJobs: CronJobRecord[];
  bots: BotSummary[];
  sessions?: SessionSummary[];
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
}

export function ObservatoryCronTab({
  hubUrl,
  cronJobs,
  bots,
  sessions,
  onOpenSession,
  onRefresh,
}: ObservatoryCronTabProps) {
  return (
    <CronStudioPanel
      hubUrl={hubUrl}
      cronJobs={cronJobs}
      bots={bots}
      sessions={sessions}
      onOpenSession={onOpenSession}
      onRefresh={onRefresh}
    />
  );
}

export interface ObservatoryFederationTabProps {
  hubUrl: string;
  onOpenSession?: (sessionId: string) => void;
}

export function ObservatoryFederationTab({
  hubUrl,
  onOpenSession,
}: ObservatoryFederationTabProps) {
  return (
    <FederationDashboardPanel
      hubUrl={hubUrl}
      onOpenSession={onOpenSession}
      variant="observatory"
    />
  );
}
