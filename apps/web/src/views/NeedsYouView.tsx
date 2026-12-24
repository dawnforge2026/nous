import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Globe,
  Inbox,
  MessageSquare,
  Plus,
  Server,
  ServerOff,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";
import {
  formatDraftReviewFeedback,
  formatNodeDisplay,
  formatRelativeTime,
  getSessionDisplayTitle,
  hubFetch,
  type BotSummary,
  type DraftReviewResponse,
  type InboxPayload,
  type SessionSummary,
} from "../lib/api.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";

type InboxFilter = "all" | "approvals" | "drafts" | "nodes" | "failed";

export interface NeedsYouViewProps {
  hubUrl: string;
  inbox: InboxPayload | null;
  bots: BotSummary[];
  sessions?: SessionSummary[];
  theme?: "light" | "dark";
  onOpenSession: (sessionId: string) => void;
  onOpenNodes: () => void;
  onOpenObservatory?: () => void;
  onCreateNewChat?: () => void;
  onRefresh: () => void;
}

export function NeedsYouView({
  hubUrl,
  inbox,
  bots,
  sessions = [],
  theme,
  onOpenSession,
  onOpenNodes,
  onOpenObservatory,
  onCreateNewChat,
  onRefresh,
}: NeedsYouViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  async function handleResolveApproval(
    approvalId: string,
    sessionId: string,
    decision: "allow_once" | "allow_session" | "reject",
  ) {
    setBusyId(approvalId);
    try {
      await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ sessionId, decision, resolvedBy: "owner-cockpit" }),
      });
      toast.success(decision === "reject" ? "已拒绝操作" : "已批准操作");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleReviewDraft(
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) {
    setBusyId(draftId);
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
      toast.error(err instanceof Error ? err.message : "审核提案失败");
    } finally {
      setBusyId(null);
    }
  }

  const approvals = inbox?.pendingApprovals ?? [];
  const drafts = inbox?.pendingDrafts ?? [];
  const offlineNodes = inbox?.offlineNodes ?? [];
  const failedJobs = inbox?.failedJobs ?? [];
  const allClear =
    approvals.length === 0 &&
    drafts.length === 0 &&
    offlineNodes.length === 0 &&
    failedJobs.length === 0;

  const recentSessions = useMemo(
    () =>
      sessions
        .filter((s) => !s.archived && s.status !== "closed")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 5),
    [sessions],
  );

  const showApprovals = (filter === "all" || filter === "approvals") && approvals.length > 0;
  const showDrafts = (filter === "all" || filter === "drafts") && drafts.length > 0;
  const showNodes = (filter === "all" || filter === "nodes") && offlineNodes.length > 0;
  const showFailed = (filter === "all" || filter === "failed") && failedJobs.length > 0;
  const filterEmpty = !allClear && !showApprovals && !showDrafts && !showNodes && !showFailed;

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
        {/* Header */}
        <div
          data-tauri-drag-region=""
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}
        >
          <div data-tauri-drag-region="">
            <h1
              data-tauri-drag-region=""
              style={{
                margin: 0,
                fontSize: 20,
                fontWeight: 650,
                letterSpacing: "-0.02em",
                display: "flex",
                alignItems: "center",
                gap: 9,
              }}
            >
              <Inbox size={20} color="var(--accent-primary)" />
              <span>待你处理 (Needs You)</span>
            </h1>
            <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
              统一聚合全部节点的 L2 高危审批、Agent 自沉淀知识提案、离线节点与异常任务。
            </p>
          </div>
          <span className={`ui-badge ${(inbox?.totalCount ?? 0) > 0 ? "ui-badge-warn" : "ui-badge-ok"}`}>
            {(inbox?.totalCount ?? 0) > 0 ? `${inbox?.totalCount} 项待处理` : "全部已清空"}
          </span>
        </div>

        {/* Filter Segmented Control (P2-4) */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div className="nous-segmented" role="tablist" aria-label="事项分类筛选">
            {(
              [
                { id: "all", label: `全部 (${inbox?.totalCount ?? 0})` },
                { id: "approvals", label: `审批 (${approvals.length})` },
                { id: "drafts", label: `提案 (${drafts.length})` },
                { id: "nodes", label: `离线 (${offlineNodes.length})` },
                { id: "failed", label: `异常 (${failedJobs.length})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                className="nous-segmented-item"
                data-active={filter === tab.id}
                onClick={() => setFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Polished Empty State with Quick Guidance & Recent Sessions (P2-4) */}
        {allClear && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div
              style={{
                padding: "40px 24px",
                borderRadius: 14,
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-surface)",
                boxShadow: "var(--shadow-xs)",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <CheckCircle2 size={32} color="var(--status-ok)" />
              <div style={{ fontSize: 15.5, fontWeight: 650 }}>当前没有需要你介入的事项</div>
              <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 460 }}>
                所有在线节点运行正常，无待审 L2 命令或知识进化提案。你可以发起新对话或查看节点与运行观测。
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", justifyContent: "center" }}>
                {onCreateNewChat && bots.length > 0 && (
                  <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateNewChat}>
                    <Plus size={14} />
                    <span>发起新对话</span>
                  </button>
                )}
                <button type="button" className="ui-btn ui-btn-sm" onClick={onOpenNodes}>
                  <Server size={14} />
                  <span>查看主机节点</span>
                </button>
                {onOpenObservatory && (
                  <button type="button" className="ui-btn ui-btn-sm" onClick={onOpenObservatory}>
                    <Activity size={14} />
                    <span>运行观测与定时任务</span>
                  </button>
                )}
              </div>
            </div>

            {recentSessions.length > 0 && (
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 12,
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                  padding: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ fontSize: 12.5, fontWeight: 650, color: "var(--text-secondary)" }}>
                  继续最近对话
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {recentSessions.map((sess) => {
                    const botName = botById.get(sess.botId)?.name;
                    return (
                      <button
                        key={sess.id}
                        type="button"
                        className="sidebar-nav-item"
                        style={{ padding: "8px 10px" }}
                        onClick={() => onOpenSession(sess.id)}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <MessageSquare size={14} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {getSessionDisplayTitle(sess, botName)}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0, fontSize: 11.5, color: "var(--text-muted)" }}>
                          {botName && <span className="ui-badge">{botName}</span>}
                          <span>{formatRelativeTime(sess.updatedAt)}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {filterEmpty && (
          <div
            style={{
              padding: "32px 20px",
              borderRadius: 12,
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-surface)",
              textAlign: "center",
              color: "var(--text-muted)",
              fontSize: 13,
            }}
          >
            当前筛选分类下暂无待处理事项。
          </div>
        )}

        {/* Section 1: Pending L2 Approvals */}
        {showApprovals && (
          <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
              <ShieldAlert size={15} color="var(--status-warn)" />
              <span>L2 高危审批 ({approvals.length})</span>
            </div>
            {approvals.map((item) => (
              <div
                key={item.approvalId}
                style={{
                  border: "1px solid var(--status-warn)",
                  borderRadius: 12,
                  padding: 15,
                  background: "var(--status-warn-bg)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>{item.toolName}</strong>
                    <span className="ui-badge">{botById.get(item.botId)?.name ?? item.botId}</span>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      {item.nodeId} · {formatRelativeTime(item.createdAt)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => onOpenSession(item.sessionId)}
                  >
                    <span>进入会话</span>
                    <ArrowUpRight size={12} />
                  </button>
                </div>

                {item.summary && <div style={{ fontSize: 13 }}>{item.summary}</div>}
                {item.commandPreview && (
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      padding: "8px 11px",
                      borderRadius: 8,
                      background: "var(--bg-surface)",
                      border: "1px solid var(--border-hairline)",
                      fontSize: 12,
                      overflowX: "auto",
                    }}
                  >
                    {item.commandPreview}
                  </pre>
                )}

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={busyId === item.approvalId}
                    onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "allow_once")}
                  >
                    仅本次允许
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-sm"
                    disabled={busyId === item.approvalId}
                    onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "allow_session")}
                  >
                    本会话允许
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-danger ui-btn-sm"
                    disabled={busyId === item.approvalId}
                    onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "reject")}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {/* Section 2: Knowledge Evolution Drafts */}
        {showDrafts && (
          <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
              <Sparkles size={15} color="var(--accent-primary)" />
              <span>知识自进化提案 ({drafts.length})</span>
            </div>
            {drafts.map((draft) => {
              const sourceBotLabel =
                draft.sourceBotName ||
                (draft.sourceBotId ? botById.get(draft.sourceBotId)?.name : undefined) ||
                draft.sourceBotSlug ||
                null;
              const isScopedKnowledgeDraft =
                draft.kind === "skill" || draft.kind === "invariant";

              return (
                <div
                  key={draft.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: 12,
                    padding: 15,
                    background: "var(--bg-surface)",
                    boxShadow: "var(--shadow-xs)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span className="ui-badge ui-badge-accent">{draft.kind}</span>
                      {sourceBotLabel && (
                        <span className="ui-badge" title={`来源 Bot：${sourceBotLabel}`}>
                          <Bot size={11} />
                          <span>{sourceBotLabel}</span>
                        </span>
                      )}
                      <strong style={{ fontSize: 13.5 }}>{draft.title}</strong>
                    </div>
                    <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      {formatRelativeTime(draft.createdAt)}
                    </span>
                  </div>

                  <div
                    style={{
                      maxHeight: 240,
                      overflowY: "auto",
                      padding: 12,
                      borderRadius: 9,
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                    }}
                  >
                    <MarkdownRenderer content={draft.contentMd} eventId={`draft_${draft.id}`} theme={theme} />
                  </div>

                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {isScopedKnowledgeDraft ? (
                      <>
                        <button
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-sm"
                          disabled={busyId === draft.id}
                          onClick={() => void handleReviewDraft(draft.id, true, "bot")}
                          title={
                            sourceBotLabel
                              ? `写入 ${sourceBotLabel} 的私有知识库（不污染其他 Bot）`
                              : "写入来源 Bot 的私有知识库"
                          }
                        >
                          <CheckCircle2 size={13} />
                          <span>批准归入该 Bot 私有库</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-sm"
                          disabled={busyId === draft.id}
                          onClick={() => void handleReviewDraft(draft.id, true, "global")}
                          title="提升为全局知识，注入到全部 Bot"
                        >
                          <Globe size={13} />
                          <span>提升为全局</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={busyId === draft.id}
                        onClick={() => void handleReviewDraft(draft.id, true)}
                      >
                        <CheckCircle2 size={13} />
                        <span>批准并提交 Git</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger ui-btn-sm"
                      disabled={busyId === draft.id}
                      onClick={() => void handleReviewDraft(draft.id, false)}
                    >
                      <XCircle size={13} />
                      <span>驳回</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* Section 3: Offline Nodes */}
        {showNodes && (
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
              <ServerOff size={15} color="var(--status-danger)" />
              <span>离线节点告警 ({offlineNodes.length})</span>
            </div>
            {offlineNodes.map((n) => (
              <div
                key={n.id}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 14px",
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{formatNodeDisplay(n)}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    <span className="mono">{n.id}</span> · {n.arch} · 最后心跳 {formatRelativeTime(n.lastHeartbeat)}
                  </div>
                </div>
                <button type="button" className="ui-btn ui-btn-xs" onClick={onOpenNodes}>
                  查看节点
                </button>
              </div>
            ))}
          </section>
        )}

        {/* Section 4: Recent Failed Jobs */}
        {showFailed && (
          <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
              <AlertTriangle size={15} color="var(--status-danger)" />
              <span>近期异常任务 ({failedJobs.length})</span>
            </div>
            {failedJobs.slice(0, 8).map((job) => (
              <div
                key={job.jobId}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: 10,
                  padding: "10px 14px",
                  background: "var(--bg-surface)",
                  boxShadow: "var(--shadow-xs)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>
                    {botById.get(job.botId)?.name ?? job.botId} · {job.sessionTitle || job.sessionId}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--status-danger)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {job.errorText || "执行异常中断"}
                  </div>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  onClick={() => onOpenSession(job.sessionId)}
                >
                  打开会话
                </button>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
