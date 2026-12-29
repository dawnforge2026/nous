import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  BellOff,
  BookmarkPlus,
  Bot,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Globe,
  HelpCircle,
  Inbox,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  ServerOff,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import {
  answerDecision,
  cancelBrowserTakeover,
  dismissDecision,
  dismissFailedJob,
  dismissFailedJobs,
  dismissOfflineNode,
  dismissTerminalAttention,
  formatDraftReviewFeedback,
  formatNodeDisplay,
  formatRelativeTime,
  getSessionDisplayTitle,
  HubApiError,
  hubFetch,
  refreshArtifactDownloadUrl,
  replyTerminalAttention,
  retryFailedJob,
  type ApprovalDecision,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type DraftReviewResponse,
  type FailedJobRecord,
  type InboxPayload,
  type NodeSummary,
  type PendingApprovalRecord,
  type SessionSummary,
  type TerminalAgentState,
  type TerminalAttentionRecord,
} from "../lib/api.js";
import { DecisionCard } from "../components/DecisionCard.js";
import {
  buildQuickCapturePrefillFromApproval,
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../components/QuickKnowledgeCaptureModal.js";
import { shouldShowGrantScopeHint } from "../components/conversation/StructuredApprovalCard.js";
import {
  getTakeoverStatusMeta,
  resolveTakeoverThumbnailUrl,
  type BrowserTakeoverRouteParams,
} from "../lib/browser-takeover-ux.js";
import { macDragRegionProps } from "../lib/platform.js";
import { foldRolloverChains } from "../lib/rollover-chains.js";
import { MarkdownRenderer } from "../components/MarkdownRenderer.js";
import "../styles/views-v2.css";

export type NeedsYouFilterId =
  | "all"
  | "decisions"
  | "approvals"
  | "takeovers"
  | "drafts"
  | "terminals"
  | "nodes"
  | "failed";

type InboxFilter = NeedsYouFilterId;

/**
 * Unified filter taxonomy shared across NeedsYouView (Full View) and NeedsYouDrawer (Slide-Over).
 */
export const NEEDS_YOU_FILTER_TAXONOMY: ReadonlyArray<{
  id: NeedsYouFilterId;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "decisions", label: "待决策" },
  { id: "approvals", label: "高危审批" },
  { id: "takeovers", label: "浏览器接管" },
  { id: "drafts", label: "知识提案" },
  { id: "terminals", label: "终端待回复" },
  { id: "nodes", label: "离线节点" },
  { id: "failed", label: "异常任务" },
];

export function buildVisibleNeedsYouFilterTabs(counts: {
  total: number;
  decisions: number;
  approvals: number;
  takeovers: number;
  drafts: number;
  terminals: number;
  nodes: number;
  failed: number;
}): Array<{ id: NeedsYouFilterId; label: string; count: number }> {
  if (counts.total <= 0) return [];
  const countMap: Record<NeedsYouFilterId, number> = {
    all: counts.total,
    decisions: counts.decisions,
    approvals: counts.approvals,
    takeovers: counts.takeovers,
    drafts: counts.drafts,
    terminals: counts.terminals,
    nodes: counts.nodes,
    failed: counts.failed,
  };
  return NEEDS_YOU_FILTER_TAXONOMY.filter(
    (item) => item.id === "all" || countMap[item.id] > 0,
  ).map((item) => ({
    id: item.id,
    label: `${item.label} (${countMap[item.id]})`,
    count: countMap[item.id],
  }));
}

/**
 * Automatically resets an active category filter back to `"all"` whenever its count drops to `0`
 * while other pending items still remain (`total > 0`), preventing empty dead-ends after resolving
 * the last item in a filtered category.
 */
export function resolveEffectiveNeedsYouFilter<T extends NeedsYouFilterId | "alerts">(
  filter: T,
  counts: {
    total: number;
    decisions: number;
    approvals: number;
    takeovers: number;
    drafts: number;
    terminals: number;
    nodes: number;
    failed: number;
  },
): T | "all" {
  if (filter === "all" || counts.total <= 0) return filter;
  const activeCount =
    filter === "alerts"
      ? counts.nodes + counts.failed
      : counts[filter as Exclude<NeedsYouFilterId, "all">];
  return activeCount <= 0 ? "all" : filter;
}

export interface TerminalAttentionTarget {
  nodeId: string;
  terminalName: string;
  terminalAddress: string;
  cwd?: string | null;
}

export function getTerminalAttentionStateMeta(state: TerminalAgentState | string): {
  label: string;
  badgeClass: string;
} {
  switch (state) {
    case "waiting_input":
      return { label: "等待输入", badgeClass: "ui-badge-warn" };
    case "needs_approval":
      return { label: "待审批", badgeClass: "ui-badge-danger" };
    case "errored":
      return { label: "异常", badgeClass: "ui-badge-danger" };
    case "running":
      return { label: "运行中", badgeClass: "ui-badge-ok" };
    case "idle":
      return { label: "空闲", badgeClass: "" };
    case "exited":
      return { label: "已退出", badgeClass: "" };
    default:
      return { label: state || "未知", badgeClass: "" };
  }
}

function NeedsYouTakeoverThumbnail({
  hubUrl,
  item,
}: {
  hubUrl: string;
  item: BrowserTakeoverRecord;
}) {
  const [failed, setFailed] = useState(false);
  const [refreshedSrc, setRefreshedSrc] = useState<string | null>(null);
  const refreshAttemptedRef = useRef<string | null>(null);
  const baseSrc = resolveTakeoverThumbnailUrl(hubUrl, item.screenshotArtifactId, item.screenshotUrl);
  const src = refreshedSrc ?? baseSrc;

  useEffect(() => {
    setFailed(false);
    setRefreshedSrc(null);
    refreshAttemptedRef.current = null;
  }, [baseSrc, item.screenshotArtifactId]);

  if (!src || failed) return null;
  return (
    <div
      style={{
        borderRadius: "var(--radius-sm)",
        overflow: "hidden",
        border: "1px solid var(--border-hairline)",
        background: "var(--bg-surface)",
        maxWidth: 320,
      }}
    >
      <img
        src={src}
        alt="待接管浏览器页面缩略图"
        loading="lazy"
        onError={() => {
          const artId = item.screenshotArtifactId;
          if (artId && hubUrl && refreshAttemptedRef.current !== artId) {
            refreshAttemptedRef.current = artId;
            void refreshArtifactDownloadUrl(hubUrl, artId).then((fresh) => {
              if (fresh) {
                setRefreshedSrc(fresh);
              } else {
                setFailed(true);
              }
            });
            return;
          }
          setFailed(true);
        }}
        style={{
          display: "block",
          width: "100%",
          maxHeight: 160,
          objectFit: "cover",
        }}
      />
    </div>
  );
}

export interface NeedsYouViewProps {
  hubUrl: string;
  inbox: InboxPayload | null;
  bots: BotSummary[];
  /** Optional explicit bot count override (defaults to `bots.length`). */
  botsCount?: number;
  nodes?: NodeSummary[];
  sessions?: SessionSummary[];
  theme?: "light" | "dark";
  /** True only on macOS Overlay titlebar; Windows/Linux never attach in-page drag regions. */
  isMacOverlay?: boolean;
  /** Optional left clearance (px) for macOS Overlay traffic lights when sidebar is collapsed. */
  topBarLeftInset?: number;
  onOpenSession: (sessionId: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onOpenTerminal?: (target: TerminalAttentionTarget) => void;
  onOpenNodes: () => void;
  onOpenObservatory?: () => void;
  onCreateNewChat?: () => void;
  /** Optional primary CTA handler when 0 Bots exist. */
  onCreateBot?: () => void;
  /** Optional inbox-specific refresh callback (falls back to `onRefresh`). */
  onRefreshInbox?: () => void;
  onRefresh: () => void;
}

export function NeedsYouView({
  hubUrl,
  inbox,
  bots,
  botsCount,
  nodes = [],
  sessions = [],
  theme,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenSession,
  onOpenBrowserTakeover,
  onOpenTerminal,
  onOpenNodes,
  onOpenObservatory,
  onCreateNewChat,
  onCreateBot,
  onRefreshInbox,
  onRefresh,
}: NeedsYouViewProps) {
  const dragProps = macDragRegionProps(Boolean(isMacOverlay));

  const [busyId, setBusyId] = useState<string | null>(null);
  const [replyDraftById, setReplyDraftById] = useState<Record<string, string>>({});
  const terminalReplyIme = useImeCompositionGuard();
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [dismissingAllFailed, setDismissingAllFailed] = useState(false);
  const [showAllFailed, setShowAllFailed] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const effectiveBotsCount = botsCount ?? bots.length;
  const triggerInboxRefresh = () => {
    if (onRefreshInbox) {
      onRefreshInbox();
    } else {
      onRefresh();
    }
  };

  async function handleResolveApproval(
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
    approvalRecord?: PendingApprovalRecord,
  ) {
    setBusyId(approvalId);
    try {
      await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ sessionId, decision, resolvedBy: "owner-cockpit" }),
      });
      if (decision === "reject" && approvalRecord) {
        const prefill = buildQuickCapturePrefillFromApproval(approvalRecord, { rejected: true });
        toast.success("已拒绝操作", {
          action: {
            label: "沉淀规则 / 记忆",
            onClick: () => setCapturePrefill(prefill),
          },
        });
      } else {
        toast.success(
          decision === "reject"
            ? "已拒绝操作"
            : decision === "allow_tree"
              ? "已批准操作（本任务树生效）"
              : decision === "allow_session"
                ? "已批准操作（本会话生效）"
                : "已批准操作",
        );
      }
      triggerInboxRefresh();
    } catch (err) {
      const isSessionMissing =
        (err instanceof HubApiError && (err.status === 404 || err.code === "SESSION_NOT_FOUND")) ||
        (err instanceof Error && /SESSION_NOT_FOUND|Unknown session|\b404\b/i.test(err.message));
      if (isSessionMissing) {
        toast.info("该会话已删除，已自动刷新待办列表");
        triggerInboxRefresh();
      } else {
        toast.error(err instanceof Error ? err.message : "审批处理失败");
      }
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancelTakeover(takeoverId: string) {
    setBusyId(`takeover:${takeoverId}`);
    try {
      await cancelBrowserTakeover(hubUrl, takeoverId, { reason: "needs_you_cancelled" });
      toast.info("已取消浏览器人工接管请求");
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAnswerDecision(
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) {
    setBusyId(`decision:${decisionId}`);
    try {
      const res = await answerDecision(hubUrl, decisionId, {
        ...payload,
        answeredBy: "owner-inbox",
      });
      toast.success(res.resumed ? "已答复决策，Bot 已自动恢复执行" : "已答复决策");
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交决策失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissDecision(decisionId: string) {
    setBusyId(`decision:${decisionId}`);
    try {
      await dismissDecision(hubUrl, decisionId, { dismissedBy: "owner-inbox" });
      toast.info("已忽略此决策请求");
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略决策失败");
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
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审核提案失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRetryFailedJob(job: FailedJobRecord) {
    setRetryingJobId(job.jobId);
    try {
      await retryFailedJob(hubUrl, job.jobId);
      toast.success("已发起重试，执行成功后将自动清除此异常提醒");
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "一键重试任务失败");
    } finally {
      setRetryingJobId(null);
    }
  }

  async function handleDismissFailedJob(jobId: string) {
    setBusyId(jobId);
    try {
      await dismissFailedJob(hubUrl, jobId);
      toast.success("已确认忽略该异常任务记录");
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略失败记录出错");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissAllFailedJobs(jobIds: string[]) {
    if (jobIds.length === 0) return;
    setDismissingAllFailed(true);
    try {
      const res = await dismissFailedJobs(hubUrl, jobIds);
      const count = res.dismissedCount ?? jobIds.length;
      toast.success(`已忽略 ${count} 条失败任务记录`);
      setShowAllFailed(false);
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量忽略失败记录出错");
    } finally {
      setDismissingAllFailed(false);
    }
  }

  async function handleDismissOfflineNode(node: NodeSummary) {
    setBusyId(`offline:${node.id}`);
    try {
      await dismissOfflineNode(hubUrl, node.id);
      toast.info(`已忽略节点「${formatNodeDisplay(node)}」的离线提醒（直至下次上线后再次离线）`);
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略离线提醒失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleReplyTerminalAttention(item: TerminalAttentionRecord) {
    const text = (replyDraftById[item.id] ?? "").trim();
    if (!text) {
      toast.warning("请输入要发送到终端的回复内容");
      return;
    }
    setBusyId(`terminal:${item.id}`);
    try {
      await replyTerminalAttention(hubUrl, item.id, { text, appendNewline: true });
      setReplyDraftById((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      toast.success(`已向终端「${item.terminalName || item.terminalAddress}」发送回复`);
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送终端回复失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissTerminalAttention(item: TerminalAttentionRecord) {
    setBusyId(`terminal:${item.id}`);
    try {
      await dismissTerminalAttention(hubUrl, item.id);
      toast.info(`已忽略终端「${item.terminalName || item.terminalAddress}」的当前提醒`);
      triggerInboxRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略终端提醒失败");
    } finally {
      setBusyId(null);
    }
  }

  const decisions: DecisionRequestRecord[] = inbox?.pendingDecisions ?? [];
  const takeovers = inbox?.pendingTakeovers ?? [];
  const terminalAttention: TerminalAttentionRecord[] = inbox?.pendingTerminalAttention ?? [];
  const approvals = inbox?.pendingApprovals ?? [];
  const drafts = inbox?.pendingDrafts ?? [];
  const offlineNodes = inbox?.offlineNodes ?? [];
  const failedJobs = inbox?.failedJobs ?? [];
  const effectiveTotalCount = Math.max(
    inbox?.totalCount ?? 0,
    decisions.length +
      takeovers.length +
      terminalAttention.length +
      approvals.length +
      drafts.length +
      offlineNodes.length +
      failedJobs.length,
  );
  const visibleFailedJobs = showAllFailed ? failedJobs : failedJobs.slice(0, 8);
  const allClear =
    decisions.length === 0 &&
    takeovers.length === 0 &&
    terminalAttention.length === 0 &&
    approvals.length === 0 &&
    drafts.length === 0 &&
    offlineNodes.length === 0 &&
    failedJobs.length === 0;

  const recentSessionChains = useMemo(
    () =>
      foldRolloverChains(
        sessions
          .filter((s) => !s.archived && s.status !== "closed")
          .sort((a, b) => b.updatedAt - a.updatedAt),
      ).slice(0, 5),
    [sessions],
  );

  const filterCounts = {
    total: effectiveTotalCount,
    decisions: decisions.length,
    approvals: approvals.length,
    takeovers: takeovers.length,
    drafts: drafts.length,
    terminals: terminalAttention.length,
    nodes: offlineNodes.length,
    failed: failedJobs.length,
  };
  const effectiveFilter = resolveEffectiveNeedsYouFilter(filter, filterCounts);

  useEffect(() => {
    if (effectiveFilter !== filter) {
      setFilter("all");
    }
  }, [effectiveFilter, filter]);

  const showDecisions = (effectiveFilter === "all" || effectiveFilter === "decisions") && decisions.length > 0;
  const showTakeovers = (effectiveFilter === "all" || effectiveFilter === "takeovers") && takeovers.length > 0;
  const showTerminalAttention =
    (effectiveFilter === "all" || effectiveFilter === "terminals") && terminalAttention.length > 0;
  const showApprovals = (effectiveFilter === "all" || effectiveFilter === "approvals") && approvals.length > 0;
  const showDrafts = (effectiveFilter === "all" || effectiveFilter === "drafts") && drafts.length > 0;
  const showNodes = (effectiveFilter === "all" || effectiveFilter === "nodes") && offlineNodes.length > 0;
  const showFailed = (effectiveFilter === "all" || effectiveFilter === "failed") && failedJobs.length > 0;
  const filterEmpty =
    !allClear &&
    !showDecisions &&
    !showTakeovers &&
    !showTerminalAttention &&
    !showApprovals &&
    !showDrafts &&
    !showNodes &&
    !showFailed;

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
      {/* Unified 48px .nous-topbar aligned with sidebar 48px divider (PR-C-1, PR-A-P0-6, FE-P1-3) */}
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
          <Inbox size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{
              fontSize: "var(--font-size-md)",
              fontWeight: 650,
              letterSpacing: "-0.015em",
            }}
          >
            待你处理 (Needs You)
          </h1>
          <span
            className={`ui-badge ${effectiveTotalCount > 0 ? "ui-badge-warn" : "ui-badge-ok"} nous-topbar-secondary-badge`}
            style={{ flexShrink: 0 }}
          >
            {effectiveTotalCount > 0 ? `${effectiveTotalCount} 项待处理` : "全部已清空"}
          </span>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {effectiveBotsCount === 0 && onCreateBot && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={onCreateBot}
              title="创建第一个 Bot"
              aria-label="创建第一个 Bot"
            >
              <Plus size={14} />
              <span className="nous-topbar-btn-label">创建第一个 Bot</span>
            </button>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={triggerInboxRefresh}
            title="刷新待办收件箱"
            aria-label="刷新待办收件箱"
          >
            <RefreshCw size={13} />
            <span className="nous-topbar-btn-label">刷新</span>
          </button>
        </div>
      </header>

      {/* Mobile-only compact meta strip (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${effectiveTotalCount > 0 ? "ui-badge-warn" : "ui-badge-ok"}`}>
          {effectiveTotalCount > 0 ? `${effectiveTotalCount} 项待处理` : "全部已清空"}
        </span>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 24px 28px" }}>
        <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 18 }}>
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>
            统一聚合全部节点的待你决策卡片、浏览器待接管、终端 Agent 待回复、L2 高危审批、Agent 自沉淀知识提案、离线节点与异常任务。
          </p>

          {/* Unified Filter Segmented Control — hidden completely on Inbox-Zero, only shows non-zero categories */}
          {!allClear && (
            <div className="nous-scroll-tabs-wrap" data-testid="needs-you-filter-bar">
              <div className="nous-scroll-tabs" style={{ paddingRight: 16 }}>
                <div className="nous-segmented" role="tablist" aria-label="事项分类筛选">
                  {buildVisibleNeedsYouFilterTabs({
                    total: effectiveTotalCount,
                    decisions: decisions.length,
                    approvals: approvals.length,
                    takeovers: takeovers.length,
                    drafts: drafts.length,
                    terminals: terminalAttention.length,
                    nodes: offlineNodes.length,
                    failed: failedJobs.length,
                  }).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      data-testid={`needs-you-filter-${tab.id}`}
                      aria-selected={effectiveFilter === tab.id}
                      className="nous-segmented-item"
                      data-active={effectiveFilter === tab.id}
                      onClick={() => setFilter(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 0-Bot Onboarding Card when other inbox items exist */}
          {!allClear && effectiveBotsCount === 0 && (
            <div
              style={{
                padding: "14px 16px",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--accent-primary)",
                background: "var(--accent-soft)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Bot size={18} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 650 }}>尚未配置任何 Bot</div>
                  <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    创建你的第一个 Bot 后，即可分配执行节点、管理知识库并开启多机协作对话。
                  </div>
                </div>
              </div>
              {onCreateBot && (
                <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateBot}>
                  <Plus size={14} />
                  <span>创建第一个 Bot</span>
                </button>
              )}
            </div>
          )}

          {/* Polished Empty State with Quick Guidance & Recent Sessions (P2-4, PR-C-6) */}
          {allClear && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div
                style={{
                  padding: "40px 24px",
                  borderRadius: "var(--radius-lg)",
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
                {effectiveBotsCount === 0 ? (
                  <Bot size={32} color="var(--accent-primary)" />
                ) : (
                  <CheckCircle2 size={32} color="var(--status-ok)" />
                )}
                <div style={{ fontSize: 15.5, fontWeight: 650 }}>
                  {effectiveBotsCount === 0
                    ? "欢迎来到 Nous，先创建你的第一个 Bot"
                    : "当前没有需要你介入的事项"}
                </div>
                <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 460 }}>
                  {effectiveBotsCount === 0
                    ? "还没有配置任何智能体 Bot。创建一个 Bot 绑定执行节点与模型后，即可开始对话、代码协作与自动化任务。"
                    : "所有在线节点运行正常，无待接管浏览器、L2 审批或知识进化提案。你可以发起新对话或查看节点与运行观测。"}
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", justifyContent: "center" }}>
                  {effectiveBotsCount === 0 && onCreateBot && (
                    <button type="button" className="ui-btn ui-btn-primary ui-btn-sm" onClick={onCreateBot}>
                      <Plus size={14} />
                      <span>创建第一个 Bot</span>
                    </button>
                  )}
                  {onCreateNewChat && effectiveBotsCount > 0 && (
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

              {recentSessionChains.length > 0 && (
                <div
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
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
                    {recentSessionChains.map((chain) => {
                      const sess = chain.latest;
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
                            {chain.segmentCount > 1 && (
                              <span className="ui-badge mono" style={{ flexShrink: 0 }}>
                                <Layers size={10} /> {chain.segmentCount} 段
                              </span>
                            )}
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
                borderRadius: "var(--radius-md)",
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

          {/* Section -1: Pending Structured Decision Cards (v0.8.0 Wave 1) */}
          {showDecisions && (
            <section
              data-testid="needs-you-decisions-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
                <HelpCircle size={15} color="var(--accent-primary)" />
                <span>待你决策 ({decisions.length})</span>
              </div>
              {decisions.map((item) => {
                const botLabel =
                  item.botName || botById.get(item.botId)?.name || item.botId || "Bot";
                return (
                  <DecisionCard
                    key={item.id}
                    theme={theme}
                    busy={busyId === `decision:${item.id}`}
                    decision={{
                      id: item.id,
                      sessionId: item.sessionId,
                      botLabel,
                      sessionTitle: item.sessionTitle,
                      title: item.title,
                      contextMd: item.contextMd,
                      question: item.question,
                      options: item.options,
                      multiSelect: item.multiSelect,
                      allowCustomText: item.allowCustomText,
                      status: item.status,
                      selectedOptionIds: item.selectedOptionIds,
                      customText: item.customText,
                      answeredBy: item.answeredBy,
                      createdAt: item.createdAt,
                      answeredAt: item.answeredAt,
                    }}
                    onOpenSession={onOpenSession}
                    onAnswer={(id, payload) => void handleAnswerDecision(id, payload)}
                    onDismiss={(id) => void handleDismissDecision(id)}
                  />
                );
              })}
            </section>
          )}

          {/* Section 0: Pending Browser Takeovers (v0.7.3 PR-2) */}
          {showTakeovers && (
            <section
              data-testid="needs-you-takeovers-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
                <Globe size={15} color="var(--status-warn)" />
                <span>待你接管 ({takeovers.length})</span>
              </div>
              {takeovers.map((item) => {
                const statusMeta = getTakeoverStatusMeta(item.status);
                const botLabel =
                  item.botName ||
                  (item.botId ? botById.get(item.botId)?.name : undefined) ||
                  item.botId ||
                  "Bot";
                const targetNode = nodeById.get(item.nodeId);
                const nodeLabel =
                  item.nodeName || (targetNode ? formatNodeDisplay(targetNode) : item.nodeId);

                return (
                  <div
                    key={item.id}
                    data-testid="needs-you-takeover-card"
                    style={{
                      border: "1px solid var(--status-warn)",
                      borderRadius: "var(--radius-md)",
                      padding: 15,
                      background: "var(--status-warn-bg)",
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
                        gap: 10,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span className={`ui-badge ${statusMeta.badgeClass}`.trim()}>{statusMeta.label}</span>
                        <span className="ui-badge">
                          <Bot size={11} />
                          <span>{botLabel}</span>
                        </span>
                        <span className="ui-badge mono" title="浏览器登录态档案">
                          {item.profileId}
                        </span>
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {nodeLabel} · {formatRelativeTime(item.createdAt)}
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

                    {item.reason && (
                      <div style={{ fontSize: 13, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>
                        {item.reason}
                      </div>
                    )}

                    {item.hintUrl && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={item.hintUrl}
                      >
                        {item.hintUrl}
                      </div>
                    )}

                    <NeedsYouTakeoverThumbnail hubUrl={hubUrl} item={item} />

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={busyId === `takeover:${item.id}`}
                        onClick={() =>
                          onOpenBrowserTakeover?.({
                            nodeId: item.nodeId,
                            profileId: item.profileId,
                            leaseId: item.leaseId ?? undefined,
                            takeoverId: item.id,
                            mode: "interactive",
                          })
                        }
                      >
                        <Globe size={13} />
                        <span>立即接管登录</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger ui-btn-sm"
                        disabled={busyId === `takeover:${item.id}`}
                        onClick={() => void handleCancelTakeover(item.id)}
                      >
                        <span>{busyId === `takeover:${item.id}` ? "取消中..." : "取消接管"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {/* Section 0.5: Terminal Agent Attention (Wave 3A: herdr-core -> Needs You) */}
          {showTerminalAttention && (
            <section
              data-testid="needs-you-terminal-attention-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
                <Terminal size={15} color="var(--status-warn)" />
                <span>终端 Agent 待回复 (Terminal Attention · {terminalAttention.length})</span>
              </div>
              {terminalAttention.map((item) => {
                const stateMeta = getTerminalAttentionStateMeta(item.state);
                const targetNode = nodeById.get(item.nodeId);
                const nodeLabel =
                  item.nodeName || (targetNode ? formatNodeDisplay(targetNode) : item.nodeId);
                const terminalLabel = item.terminalName || item.terminalAddress;
                const draft = replyDraftById[item.id] ?? "";
                const isBusy = busyId === `terminal:${item.id}`;
                const isDanger = item.state === "needs_approval" || item.state === "errored";

                return (
                  <div
                    key={item.id}
                    data-testid="needs-you-terminal-attention-card"
                    style={{
                      border: `1px solid ${isDanger ? "var(--status-danger)" : "var(--status-warn)"}`,
                      borderRadius: "var(--radius-md)",
                      padding: 15,
                      background: isDanger ? "var(--status-danger-bg)" : "var(--status-warn-bg)",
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
                        gap: 10,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span
                          className={`ui-badge ${stateMeta.badgeClass}`.trim()}
                          data-testid="terminal-attention-state-badge"
                        >
                          {stateMeta.label}
                        </span>
                        {item.agentKind && (
                          <span
                            className="ui-badge ui-badge-accent mono"
                            data-testid="terminal-attention-agent-badge"
                          >
                            {item.agentKind}
                          </span>
                        )}
                        <strong className="mono" style={{ fontSize: 13 }}>
                          {terminalLabel}
                        </strong>
                        {item.terminalName && item.terminalName !== item.terminalAddress && (
                          <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                            ({item.terminalAddress})
                          </span>
                        )}
                        {typeof item.turn === "number" && (
                          <span
                            className="ui-badge mono"
                            data-testid="terminal-attention-turn-badge"
                          >
                            Turn #{item.turn}
                          </span>
                        )}
                        <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {nodeLabel} · {formatRelativeTime(item.lastSeenAt)}
                        </span>
                      </div>

                      {onOpenTerminal && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => {
                            onOpenTerminal({
                              nodeId: item.nodeId,
                              terminalName: terminalLabel,
                              terminalAddress: item.terminalAddress,
                              cwd: item.cwd,
                            });
                          }}
                        >
                          <Terminal size={12} />
                          <span>跳入终端</span>
                          <ArrowUpRight size={12} />
                        </button>
                      )}
                    </div>

                    {item.cwd && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={item.cwd}
                      >
                        {item.cwd}
                      </div>
                    )}

                    {item.snippet && (
                      <pre
                        className="mono"
                        data-testid="terminal-attention-snippet"
                        style={{
                          margin: 0,
                          padding: "8px 11px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 12,
                          lineHeight: 1.5,
                          overflowX: "auto",
                          maxHeight: 180,
                          overflowY: "auto",
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {item.snippet}
                      </pre>
                    )}

                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (terminalReplyIme.isRecentlyComposing()) return;
                        void handleReplyTerminalAttention(item);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <input
                        type="text"
                        className="ui-input mono"
                        data-testid="terminal-attention-reply-input"
                        placeholder="输入回复发送到该终端（如 y / 确认方案 / 具体指令）..."
                        value={draft}
                        disabled={isBusy}
                        onChange={(e) =>
                          setReplyDraftById((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        {...terminalReplyIme.compositionProps}
                        onKeyDown={(e) => {
                          terminalReplyIme.blockPostCompositionFormEnter(e);
                        }}
                        style={{
                          flex: "1 1 240px",
                          minWidth: 180,
                          fontSize: 12.5,
                          padding: "6px 10px",
                          background: "var(--bg-surface)",
                        }}
                      />
                      <button
                        type="submit"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={isBusy || !draft.trim()}
                      >
                        {isBusy ? <Loader2 size={13} className="nous-spin" /> : <Send size={13} />}
                        <span>{isBusy ? "发送中..." : "发送回复"}</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleDismissTerminalAttention(item)}
                      >
                        <BellOff size={13} />
                        <span>忽略</span>
                      </button>
                    </form>
                  </div>
                );
              })}
            </section>
          )}

          {/* Section 1: Pending L2 Approvals with matchedRule & matchedSnippet highlight (PR-A-P0-9) */}
          {showApprovals && (
            <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
                <ShieldAlert size={15} color="var(--status-warn)" />
                <span>L2 高危审批 ({approvals.length})</span>
              </div>
              {approvals.map((item) => {
                const snippet = item.matchedSnippet?.trim() || "";
                const commandPreview = item.commandPreview?.trim() || "";
                const showSeparateCommand = Boolean(commandPreview && commandPreview !== snippet);
                const isHardL2 = Boolean(item.denyAllowSession === true || item.riskTier === "hard_l2");

                return (
                  <div
                    key={item.approvalId}
                    data-testid="needs-you-approval-card"
                    style={{
                      border: `1px solid ${isHardL2 ? "var(--status-danger)" : "var(--status-warn)"}`,
                      borderRadius: "var(--radius-md)",
                      padding: 15,
                      background: isHardL2 ? "var(--status-danger-bg)" : "var(--status-warn-bg)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 13.5 }}>{item.toolName}</strong>
                        <span
                          className={`ui-badge ${isHardL2 ? "ui-badge-danger" : "ui-badge-warn"}`}
                          data-testid="approval-risk-tier"
                        >
                          {isHardL2 ? "高危必审" : "常规审批"}
                        </span>
                        <span className="ui-badge">{botById.get(item.botId)?.name ?? item.botId}</span>
                        {item.matchedRule && (
                          <span
                            className="ui-badge ui-badge-danger mono"
                            data-testid="approval-matched-rule"
                            title={`触发安全策略规则：${item.matchedRule}`}
                          >
                            规则: {item.matchedRule}
                          </span>
                        )}
                        {shouldShowGrantScopeHint(item.matchedRule, item.grantScopeHint) && (
                          <span
                            className="ui-badge mono"
                            data-testid="approval-scope-hint"
                            title="授权作用域提示"
                          >
                            {item.grantScopeHint}
                          </span>
                        )}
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

                    {snippet && (
                      <div
                        data-testid="approval-matched-snippet"
                        style={{
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--status-danger)",
                          borderLeft: "3px solid var(--status-danger)",
                          background: "var(--bg-surface)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            padding: "3px 10px",
                            background: "var(--status-danger-bg)",
                            color: "var(--status-danger)",
                            fontSize: 11,
                            fontWeight: 600,
                          }}
                        >
                          触发片段 (Matched Snippet)
                        </div>
                        <pre
                          className="mono"
                          style={{
                            margin: 0,
                            padding: "7px 10px",
                            fontSize: 12,
                            overflowX: "auto",
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                            color: "var(--status-danger)",
                          }}
                        >
                          ▶ {snippet}
                        </pre>
                      </div>
                    )}

                    {showSeparateCommand && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: "8px 11px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 12,
                          overflowX: "auto",
                          maxHeight: 200,
                          overflowY: "auto",
                        }}
                      >
                        {commandPreview}
                      </pre>
                    )}

                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-sm"
                        disabled={busyId === item.approvalId}
                        onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "allow_once")}
                      >
                        仅本次允许
                      </button>
                      {!isHardL2 && (
                        <>
                          <button
                            type="button"
                            className="ui-btn ui-btn-sm"
                            data-testid="approval-allow-session-btn"
                            disabled={busyId === item.approvalId}
                            onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "allow_session")}
                          >
                            {item.matchedRule
                              ? `本会话允许同类（${item.matchedRule}）`
                              : "本会话允许同类"}
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-sm"
                            data-testid="approval-allow-tree-btn"
                            disabled={busyId === item.approvalId}
                            onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "allow_tree")}
                          >
                            本任务树允许
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger ui-btn-sm"
                        disabled={busyId === item.approvalId}
                        onClick={() => void handleResolveApproval(item.approvalId, item.sessionId, "reject", item)}
                      >
                        拒绝
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        data-testid="approval-quick-capture-btn"
                        title="将此审批规则沉淀为现态记忆卡片或运行时硬红线草案"
                        onClick={() =>
                          setCapturePrefill(
                            buildQuickCapturePrefillFromApproval(item, { rejected: false }),
                          )
                        }
                      >
                        <BookmarkPlus size={12} />
                        <span>沉淀规则 / 记忆</span>
                      </button>
                      {isHardL2 && (
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          高危操作仅支持单次确认
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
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
                      borderRadius: "var(--radius-md)",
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
                        {draft.sourceKind === "trajectory_distill" && (
                          <span
                            className="ui-badge ui-badge-warn"
                            data-testid="draft-source-trajectory-badge"
                            title="由轨迹摩擦蒸馏器自动提取（报错 -> 修复恢复闭环），需 Owner 审批后写入知识库"
                          >
                            轨迹自动蒸馏
                          </span>
                        )}
                        {draft.sourceKind === "explicit_friction" && (
                          <span className="ui-badge">显式 Friction 沉淀</span>
                        )}
                        {draft.anomalyId && (
                          <span
                            className="ui-badge mono"
                            data-testid="draft-linked-anomaly-badge"
                            title={`关联 AgentOps 异常：${draft.anomalyId}`}
                          >
                            异常 {draft.anomalyId}
                          </span>
                        )}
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
                        borderRadius: "var(--radius-md)",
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
                        className="ui-btn ui-btn-danger-ghost ui-btn-sm"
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
                    borderRadius: "var(--radius-md)",
                    padding: "10px 14px",
                    background: "var(--bg-surface)",
                    boxShadow: "var(--shadow-xs)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{formatNodeDisplay(n)}</div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      <span className="mono">{n.id}</span> · {n.arch} · 最后心跳 {formatRelativeTime(n.lastHeartbeat)}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={busyId === `offline:${n.id}`}
                      onClick={() => void handleDismissOfflineNode(n)}
                      title="直至该节点下次上线后再次离线"
                    >
                      <BellOff size={12} />
                      <span>{busyId === `offline:${n.id}` ? "处理中..." : "忽略此离线提醒"}</span>
                    </button>
                    <button type="button" className="ui-btn ui-btn-xs" onClick={onOpenNodes}>
                      查看节点
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Section 4: Recent Failed Jobs with Expand-All + Per-Job & Bulk Dismiss (PR-C-6) */}
          {showFailed && (
            <section style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 650, display: "flex", alignItems: "center", gap: 7 }}>
                  <AlertTriangle size={15} color="var(--status-danger)" />
                  <span>近期异常任务 ({failedJobs.length})</span>
                </div>
                <button
                  type="button"
                  className="ui-btn ui-btn-xs"
                  disabled={dismissingAllFailed}
                  onClick={() => void handleDismissAllFailedJobs(failedJobs.map((j) => j.jobId))}
                  title="将当前全部历史失败记录标记为已读并消除红点计数"
                >
                  <CheckCheck size={12} />
                  <span>{dismissingAllFailed ? "处理中..." : "忽略全部失败记录"}</span>
                </button>
              </div>

              {visibleFailedJobs.map((job) => (
                <div
                  key={job.jobId}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    padding: "10px 14px",
                    background: "var(--bg-surface)",
                    boxShadow: "var(--shadow-xs)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                    <div style={{ fontWeight: 600, fontSize: 13, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span>{botById.get(job.botId)?.name ?? job.botId} · {job.sessionTitle || job.sessionId}</span>
                      <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                        {formatRelativeTime(job.finishedAt ?? job.createdAt)}
                      </span>
                    </div>
                    <div
                      title={job.errorText || "执行异常中断"}
                      style={{
                        fontSize: 12,
                        color: "var(--status-danger)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        marginTop: 2,
                      }}
                    >
                      {job.errorText || "执行异常中断"}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={retryingJobId === job.jobId || busyId === job.jobId || dismissingAllFailed}
                      onClick={() => void handleRetryFailedJob(job)}
                      title="重新执行该失败任务，成功后自动清除此异常提醒"
                    >
                      {retryingJobId === job.jobId ? (
                        <Loader2 size={12} className="nous-spin" />
                      ) : (
                        <RotateCcw size={12} />
                      )}
                      <span>{retryingJobId === job.jobId ? "重试中..." : "一键重试"}</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => onOpenSession(job.sessionId)}
                    >
                      查看会话
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={retryingJobId === job.jobId || busyId === job.jobId || dismissingAllFailed}
                      onClick={() => void handleDismissFailedJob(job.jobId)}
                      title="忽略该异常记录并标记已读"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <Check size={12} />
                      <span>忽略</span>
                    </button>
                  </div>
                </div>
              ))}

              {failedJobs.length > 8 && (
                <div style={{ display: "flex", justifyContent: "center", paddingTop: 2 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-sm"
                    onClick={() => setShowAllFailed((v) => !v)}
                  >
                    {showAllFailed ? (
                      <>
                        <ChevronUp size={13} />
                        <span>收起（仅显示前 8 条）</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown size={13} />
                        <span>展开全部 ({failedJobs.length} 条)</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
      <QuickKnowledgeCaptureModal
        open={Boolean(capturePrefill)}
        hubUrl={hubUrl}
        prefill={capturePrefill}
        bots={bots}
        onClose={() => setCapturePrefill(null)}
        onSaved={triggerInboxRefresh}
      />
    </div>
  );
}
