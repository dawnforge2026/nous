import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpRight,
  BellOff,
  Bot,
  Check,
  CheckCircle2,
  Globe,
  HelpCircle,
  Inbox,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Send,
  ServerOff,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import {
  answerDecision,
  cancelBrowserTakeover,
  dismissDecision,
  dismissFailedJob,
  dismissOfflineNode,
  dismissTerminalAttention,
  formatDraftReviewFeedback,
  formatNodeDisplay,
  formatRelativeTime,
  HubApiError,
  hubFetch,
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
  type SkillDraftRecord,
  type TerminalAttentionRecord,
} from "../../lib/api.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import type { TurnApprovalItem, TurnTakeoverItem } from "../../lib/chat-stream.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  buildVisibleNeedsYouFilterTabs,
  getTerminalAttentionStateMeta,
  type NeedsYouFilterId,
  type TerminalAttentionTarget,
} from "../../views/NeedsYouView.js";
import "../../styles/views-v2.css";
import { DecisionCard } from "../DecisionCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { BrowserTakeoverCard } from "../conversation/BrowserTakeoverCard.js";
import { StructuredApprovalCard } from "../conversation/StructuredApprovalCard.js";

export type NeedsYouDrawerFilter = NeedsYouFilterId | "alerts";

/**
 * Pure Escape-key handler for NeedsYouDrawer so keyboard dismissal is cleanly testable
 * and never triggers while IME composition is active.
 */
export function handleNeedsYouDrawerKeyDown(
  e: {
    key: string;
    isComposing?: boolean;
    defaultPrevented?: boolean;
    preventDefault: () => void;
    stopPropagation?: () => void;
  },
  onClose: () => void,
): boolean {
  if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) {
    return false;
  }
  e.preventDefault();
  e.stopPropagation?.();
  onClose();
  return true;
}

export async function dispatchDrawerApprovalResolve(args: {
  hubUrl: string;
  approvalId: string;
  sessionId: string;
  decision: ApprovalDecision;
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onResolveApproval) {
    await args.onResolveApproval(args.approvalId, args.sessionId, args.decision);
    return;
  }
  try {
    await hubFetch(args.hubUrl, `/api/v1/approvals/${encodeURIComponent(args.approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify({
        sessionId: args.sessionId,
        decision: args.decision,
        resolvedBy: "owner-drawer",
      }),
    });
    toast.success(
      args.decision === "reject"
        ? "已拒绝操作"
        : args.decision === "allow_tree"
          ? "已批准操作（本任务树生效）"
          : args.decision === "allow_session"
            ? "已批准操作（本会话生效）"
            : "已批准操作",
    );
    args.onRefresh?.();
  } catch (err) {
    const isSessionMissing =
      (err instanceof HubApiError && (err.status === 404 || err.code === "SESSION_NOT_FOUND")) ||
      (err instanceof Error && /SESSION_NOT_FOUND|Unknown session|\b404\b/i.test(err.message));
    if (isSessionMissing) {
      toast.info("该会话已删除，已自动刷新待办列表");
      args.onRefresh?.();
    } else {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }
}

export async function dispatchDrawerDecisionAnswer(args: {
  hubUrl: string;
  decisionId: string;
  payload: { selectedOptionIds?: string[]; customText?: string };
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onAnswerDecision) {
    await args.onAnswerDecision(args.decisionId, args.payload);
    return;
  }
  try {
    const res = await answerDecision(args.hubUrl, args.decisionId, {
      ...args.payload,
      answeredBy: "owner-drawer",
    });
    toast.success(res.resumed ? "已答复决策，Bot 已自动恢复执行" : "已答复决策");
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "提交决策失败");
  }
}

export async function dispatchDrawerDraftReview(args: {
  hubUrl: string;
  draftId: string;
  approve: boolean;
  scope?: "bot" | "global";
  onReviewDraft?: (
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) => void | Promise<void>;
  onRefresh?: () => void;
}): Promise<void> {
  if (args.onReviewDraft) {
    await args.onReviewDraft(args.draftId, args.approve, args.scope);
    return;
  }
  try {
    const res = await hubFetch<DraftReviewResponse>(
      args.hubUrl,
      `/api/v1/drafts/${encodeURIComponent(args.draftId)}/review`,
      {
        method: "POST",
        body: JSON.stringify({ approve: args.approve, ...(args.scope ? { scope: args.scope } : {}) }),
      },
    );
    const feedback = formatDraftReviewFeedback({
      approve: args.approve,
      requestedScope: args.scope,
      res,
    });
    if (feedback.variant === "warning") {
      toast.warning(feedback.message);
    } else {
      toast.success(feedback.message);
    }
    args.onRefresh?.();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "审核提案失败");
  }
}

function toApprovalCardItem(appr: PendingApprovalRecord): TurnApprovalItem {
  return {
    approvalId: appr.approvalId,
    toolName: appr.toolName,
    summary: appr.summary,
    ...(appr.commandPreview ? { commandPreview: appr.commandPreview } : {}),
    ...(appr.matchedRule ? { matchedRule: appr.matchedRule } : {}),
    ...(appr.matchedSnippet ? { matchedSnippet: appr.matchedSnippet } : {}),
    ...(appr.denyAllowSession !== undefined ? { denyAllowSession: appr.denyAllowSession } : {}),
    ...(appr.riskTier ? { riskTier: appr.riskTier } : {}),
    ...(appr.grantScopeHint ? { grantScopeHint: appr.grantScopeHint } : {}),
    level: appr.level || "L2",
    createdAt: appr.createdAt,
  };
}

function toTakeoverCardItem(tk: BrowserTakeoverRecord): TurnTakeoverItem {
  return {
    takeoverId: tk.id,
    nodeId: tk.nodeId,
    profileId: tk.profileId,
    ...(tk.leaseId ? { leaseId: tk.leaseId } : {}),
    ...(tk.tabLabel ? { tabLabel: tk.tabLabel } : {}),
    origin: tk.origin,
    status: tk.status,
    reason: tk.reason,
    ...(tk.hintUrl ? { hintUrl: tk.hintUrl } : {}),
    ...(tk.checkUrl ? { checkUrl: tk.checkUrl } : {}),
    ...(tk.loginUrlPattern ? { loginUrlPattern: tk.loginUrlPattern } : {}),
    ...(tk.screenshotArtifactId ? { screenshotArtifactId: tk.screenshotArtifactId } : {}),
    ...(tk.screenshotUrl ? { screenshotUrl: tk.screenshotUrl } : {}),
    createdAt: tk.createdAt,
  };
}

export interface NeedsYouDrawerProps {
  open: boolean;
  onClose: () => void;
  onExpandFullView: () => void;
  hubUrl: string;
  inbox: InboxPayload | null;
  bots: BotSummary[];
  nodes?: NodeSummary[];
  theme?: "light" | "dark";
  initialFilter?: NeedsYouDrawerFilter;
  onOpenSession: (sessionId: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onOpenTerminal?: (target: TerminalAttentionTarget) => void;
  onOpenNodes?: () => void;
  onRefresh?: () => void;
  /** Optional override handlers for clean unit tests / custom integrations */
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
  ) => void | Promise<void>;
  onDismissDecision?: (decisionId: string) => void | Promise<void>;
  onCancelTakeover?: (takeoverId: string) => void | Promise<void>;
  onReviewDraft?: (
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) => void | Promise<void>;
  onReplyTerminalAttention?: (
    item: TerminalAttentionRecord,
    text: string,
  ) => void | Promise<void>;
  onDismissTerminalAttention?: (item: TerminalAttentionRecord) => void | Promise<void>;
}

/**
 * Non-disruptive global slide-over Needs You Drawer overlaid on the right edge so the user
 * can triage and resolve approvals, decisions, takeovers, drafts, and terminal attentions
 * without unmounting the active ConversationStage or losing scroll/composer drafts.
 */
export function NeedsYouDrawer({
  open,
  onClose,
  onExpandFullView,
  hubUrl,
  inbox,
  bots,
  nodes = [],
  theme = "light",
  initialFilter = "all",
  onOpenSession,
  onOpenBrowserTakeover,
  onOpenTerminal,
  onOpenNodes,
  onRefresh,
  onResolveApproval,
  onAnswerDecision,
  onDismissDecision,
  onCancelTakeover,
  onReviewDraft,
  onReplyTerminalAttention,
  onDismissTerminalAttention,
}: NeedsYouDrawerProps) {
  const [filter, setFilter] = useState<NeedsYouDrawerFilter>(initialFilter);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [replyDraftById, setReplyDraftById] = useState<Record<string, string>>({});
  const terminalIme = useImeCompositionGuard();

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      handleNeedsYouDrawerKeyDown(e, onClose);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const decisions: DecisionRequestRecord[] = inbox?.pendingDecisions ?? [];
  const approvals: PendingApprovalRecord[] = inbox?.pendingApprovals ?? [];
  const takeovers: BrowserTakeoverRecord[] = inbox?.pendingTakeovers ?? [];
  const drafts: SkillDraftRecord[] = inbox?.pendingDrafts ?? [];
  const terminalAttention: TerminalAttentionRecord[] =
    inbox?.pendingTerminalAttention ??
    (inbox as (InboxPayload & { pendingTerminalAttentions?: TerminalAttentionRecord[] }) | null)
      ?.pendingTerminalAttentions ??
    [];
  const offlineNodes: NodeSummary[] = inbox?.offlineNodes ?? [];
  const failedJobs: FailedJobRecord[] = inbox?.failedJobs ?? [];
  const alertsCount = offlineNodes.length + failedJobs.length;

  const effectiveTotalCount = Math.max(
    inbox?.totalCount ?? 0,
    decisions.length +
      approvals.length +
      takeovers.length +
      drafts.length +
      terminalAttention.length +
      alertsCount,
  );
  const allClear = effectiveTotalCount === 0;

  const showDecisions = (filter === "all" || filter === "decisions") && decisions.length > 0;
  const showApprovals = (filter === "all" || filter === "approvals") && approvals.length > 0;
  const showTakeovers = (filter === "all" || filter === "takeovers") && takeovers.length > 0;
  const showDrafts = (filter === "all" || filter === "drafts") && drafts.length > 0;
  const showTerminals = (filter === "all" || filter === "terminals") && terminalAttention.length > 0;
  const showNodes = (filter === "all" || filter === "nodes" || filter === "alerts") && offlineNodes.length > 0;
  const showFailed = (filter === "all" || filter === "failed" || filter === "alerts") && failedJobs.length > 0;
  const showAlerts = showNodes || showFailed;
  const filterEmpty =
    !allClear &&
    !showDecisions &&
    !showApprovals &&
    !showTakeovers &&
    !showDrafts &&
    !showTerminals &&
    !showNodes &&
    !showFailed;

  async function handleResolveApproval(
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) {
    setBusyId(`approval:${approvalId}`);
    try {
      await dispatchDrawerApprovalResolve({
        hubUrl,
        approvalId,
        sessionId,
        decision,
        onResolveApproval,
        onRefresh,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleAnswerDecision(
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string },
  ) {
    setBusyId(`decision:${decisionId}`);
    try {
      await dispatchDrawerDecisionAnswer({
        hubUrl,
        decisionId,
        payload,
        onAnswerDecision,
        onRefresh,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissDecision(decisionId: string) {
    setBusyId(`decision:${decisionId}`);
    try {
      if (onDismissDecision) {
        await onDismissDecision(decisionId);
        return;
      }
      await dismissDecision(hubUrl, decisionId, { dismissedBy: "owner-drawer" });
      toast.info("已忽略此决策请求");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略决策失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancelTakeover(takeoverId: string) {
    setBusyId(`takeover:${takeoverId}`);
    try {
      if (onCancelTakeover) {
        await onCancelTakeover(takeoverId);
        return;
      }
      await cancelBrowserTakeover(hubUrl, takeoverId, { reason: "drawer_cancelled" });
      toast.info("已取消浏览器人工接管请求");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleReviewDraft(
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) {
    setBusyId(`draft:${draftId}`);
    try {
      await dispatchDrawerDraftReview({
        hubUrl,
        draftId,
        approve,
        scope,
        onReviewDraft,
        onRefresh,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleReplyTerminal(item: TerminalAttentionRecord) {
    const text = (replyDraftById[item.id] ?? "").trim();
    if (!text) {
      toast.warning("请输入要发送到终端的回复内容");
      return;
    }
    setBusyId(`terminal:${item.id}`);
    try {
      if (onReplyTerminalAttention) {
        await onReplyTerminalAttention(item, text);
      } else {
        await replyTerminalAttention(hubUrl, item.id, { text, appendNewline: true });
        toast.success(`已向终端「${item.terminalName || item.terminalAddress}」发送回复`);
        onRefresh?.();
      }
      setReplyDraftById((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送终端回复失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissTerminal(item: TerminalAttentionRecord) {
    setBusyId(`terminal:${item.id}`);
    try {
      if (onDismissTerminalAttention) {
        await onDismissTerminalAttention(item);
        return;
      }
      await dismissTerminalAttention(hubUrl, item.id);
      toast.info(`已忽略终端「${item.terminalName || item.terminalAddress}」的提醒`);
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略终端提醒失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissOffline(node: NodeSummary) {
    setBusyId(`offline:${node.id}`);
    try {
      await dismissOfflineNode(hubUrl, node.id);
      toast.info(`已忽略节点「${formatNodeDisplay(node)}」的离线提醒`);
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略离线提醒失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRetryJob(job: FailedJobRecord) {
    setBusyId(`job:${job.jobId}`);
    try {
      await retryFailedJob(hubUrl, job.jobId);
      toast.success("已发起重试");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "一键重试失败");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDismissJob(jobId: string) {
    setBusyId(`job:${jobId}`);
    try {
      await dismissFailedJob(hubUrl, jobId);
      toast.success("已忽略失败记录");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略失败记录出错");
    } finally {
      setBusyId(null);
    }
  }

  const tabs = buildVisibleNeedsYouFilterTabs({
    total: effectiveTotalCount,
    decisions: decisions.length,
    approvals: approvals.length,
    takeovers: takeovers.length,
    drafts: drafts.length,
    terminals: terminalAttention.length,
    nodes: offlineNodes.length,
    failed: failedJobs.length,
  });

  return (
    <>
      <div
        data-testid="needs-you-drawer-backdrop"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 55,
          background: "rgba(15, 23, 42, 0.34)",
          backdropFilter: "blur(2px)",
        }}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="待你处理抽屉"
        data-state="open"
        data-testid="needs-you-drawer"
        style={{
          position: "fixed",
          top: 0,
          right: 0,
          bottom: 0,
          zIndex: 56,
          width: "min(560px, calc(100vw - 32px))",
          maxWidth: "100vw",
          background: "var(--bg-canvas)",
          borderLeft: "1px solid var(--border-strong)",
          boxShadow: "var(--shadow-md)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Drawer Header */}
        <header
          className="nous-topbar"
          style={{
            background: "var(--bg-surface)",
            padding: "0 14px",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Inbox size={16} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            <h2
              style={{
                margin: 0,
                fontSize: 14.5,
                fontWeight: 650,
                whiteSpace: "nowrap",
              }}
            >
              待你处理
            </h2>
            <span
              className={`ui-badge ${effectiveTotalCount > 0 ? "ui-badge-warn" : "ui-badge-ok"}`}
              style={{ flexShrink: 0 }}
            >
              {effectiveTotalCount > 0 ? `${effectiveTotalCount} 项` : "已清空"}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {onRefresh && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={onRefresh}
                title="刷新待办"
                aria-label="刷新待办"
              >
                <RefreshCw size={13} />
              </button>
            )}
            <button
              type="button"
              data-testid="needs-you-drawer-expand-btn"
              className="ui-btn ui-btn-xs"
              onClick={onExpandFullView}
              title="切换到全屏待你处理总台"
            >
              <Maximize2 size={12} />
              <span>展开全屏总台</span>
            </button>
            <button
              type="button"
              data-testid="needs-you-drawer-close-btn"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onClose}
              title="关闭抽屉 (Esc)"
              aria-label="关闭待你处理抽屉"
              style={{ width: 26, padding: 0 }}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {/* Unified Filter Segmented Bar — hidden completely when inbox is empty */}
        {!allClear && tabs.length > 0 && (
          <div
            data-testid="drawer-filter-bar"
            style={{
              padding: "10px 14px 8px",
              borderBottom: "1px solid var(--border-hairline)",
              background: "var(--bg-surface)",
              flexShrink: 0,
            }}
          >
            <div className="nous-scroll-tabs-wrap">
              <div className="nous-scroll-tabs" style={{ paddingRight: 16 }}>
                <div className="nous-segmented" role="tablist" aria-label="待你处理抽屉筛选">
                  {tabs.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={filter === tab.id}
                      data-testid={`drawer-filter-${tab.id}`}
                      className="nous-segmented-item"
                      data-active={filter === tab.id}
                      style={{ height: 25, padding: "0 9px", fontSize: 12 }}
                      onClick={() => setFilter(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Scrollable Content */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: "14px 14px 24px",
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          {allClear && (
            <div
              data-testid="drawer-empty-state"
              style={{
                padding: "36px 20px",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-surface)",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
              }}
            >
              <CheckCircle2 size={28} color="var(--status-ok)" />
              <div style={{ fontSize: 14.5, fontWeight: 650 }}>当前没有需要你介入的事项</div>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                你可以继续当前对话，无需离开当前上下文。
              </div>
            </div>
          )}

          {filterEmpty && (
            <div
              style={{
                padding: "28px 16px",
                borderRadius: "var(--radius-md)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-surface)",
                textAlign: "center",
                color: "var(--text-muted)",
                fontSize: 12.5,
              }}
            >
              当前筛选分类下暂无待处理事项。
            </div>
          )}

          {/* Pending Decisions */}
          {showDecisions && (
            <section
              data-testid="drawer-decisions-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <HelpCircle size={14} color="var(--accent-primary)" />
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
                    onOpenSession={(sid) => {
                      onClose();
                      onOpenSession(sid);
                    }}
                    onAnswer={(id, payload) => void handleAnswerDecision(id, payload)}
                    onDismiss={(id) => void handleDismissDecision(id)}
                  />
                );
              })}
            </section>
          )}

          {/* Pending Approvals */}
          {showApprovals && (
            <section
              data-testid="drawer-approvals-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <ShieldAlert size={14} color="var(--status-warn)" />
                <span>L2 人工审批 ({approvals.length})</span>
              </div>
              {approvals.map((item) => {
                const botLabel = botById.get(item.botId)?.name ?? item.botId;
                return (
                  <div
                    key={item.approvalId}
                    data-testid="drawer-approval-item"
                    style={{ display: "flex", flexDirection: "column", gap: 4 }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "0 2px",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span className="ui-badge">
                          <Bot size={10} />
                          <span>{botLabel}</span>
                        </span>
                        {item.sessionTitle && (
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {item.sessionTitle}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={() => {
                          onClose();
                          onOpenSession(item.sessionId);
                        }}
                      >
                        <span>进入会话</span>
                        <ArrowUpRight size={11} />
                      </button>
                    </div>
                    <StructuredApprovalCard
                      approval={toApprovalCardItem(item)}
                      isCancelled={false}
                      onResolve={(id, decision) =>
                        void handleResolveApproval(id, item.sessionId, decision)
                      }
                    />
                  </div>
                );
              })}
            </section>
          )}

          {/* Pending Browser Takeovers */}
          {showTakeovers && (
            <section
              data-testid="drawer-takeovers-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <Globe size={14} color="var(--status-warn)" />
                <span>浏览器待接管 ({takeovers.length})</span>
              </div>
              {takeovers.map((item) => {
                const targetNode = nodeById.get(item.nodeId);
                const nodeLabel =
                  item.nodeName || (targetNode ? formatNodeDisplay(targetNode) : item.nodeId);
                const botLabel =
                  item.botName ||
                  (item.botId ? botById.get(item.botId)?.name : undefined) ||
                  item.botId ||
                  "Bot";
                return (
                  <div
                    key={item.id}
                    data-testid="drawer-takeover-item"
                    style={{ display: "flex", flexDirection: "column", gap: 4 }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "0 2px",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <span className="ui-badge">
                        <Bot size={10} />
                        <span>{botLabel}</span>
                      </span>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        onClick={() => {
                          onClose();
                          onOpenSession(item.sessionId);
                        }}
                      >
                        <span>进入会话</span>
                        <ArrowUpRight size={11} />
                      </button>
                    </div>
                    <BrowserTakeoverCard
                      hubUrl={hubUrl}
                      takeover={toTakeoverCardItem(item)}
                      nodeLabel={nodeLabel}
                      cancelling={busyId === `takeover:${item.id}`}
                      onTakeover={(params) => {
                        onClose();
                        onOpenBrowserTakeover?.(params);
                      }}
                      onCancel={(id) => void handleCancelTakeover(id)}
                    />
                  </div>
                );
              })}
            </section>
          )}

          {/* Pending Knowledge Drafts */}
          {showDrafts && (
            <section
              data-testid="drawer-drafts-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <Sparkles size={14} color="var(--accent-primary)" />
                <span>知识进化提案 ({drafts.length})</span>
              </div>
              {drafts.map((draft) => {
                const sourceBotLabel =
                  draft.sourceBotName ||
                  (draft.sourceBotId ? botById.get(draft.sourceBotId)?.name : undefined) ||
                  draft.sourceBotSlug ||
                  null;
                const isScoped = draft.kind === "skill" || draft.kind === "invariant";
                const isBusy = busyId === `draft:${draft.id}`;
                return (
                  <div
                    key={draft.id}
                    data-testid="drawer-draft-card"
                    style={{
                      border: "1px solid var(--border-hairline)",
                      borderRadius: "var(--radius-md)",
                      padding: 12,
                      background: "var(--bg-surface)",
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
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className="ui-badge ui-badge-accent">{draft.kind}</span>
                        {sourceBotLabel && (
                          <span className="ui-badge">
                            <Bot size={10} />
                            <span>{sourceBotLabel}</span>
                          </span>
                        )}
                        <strong style={{ fontSize: 13 }}>{draft.title}</strong>
                      </div>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {formatRelativeTime(draft.createdAt)}
                        </span>
                        {draft.sourceSession && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            onClick={() => {
                              onClose();
                              onOpenSession(draft.sourceSession);
                            }}
                          >
                            <span>会话</span>
                            <ArrowUpRight size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div
                      style={{
                        maxHeight: 160,
                        overflowY: "auto",
                        padding: 10,
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12.5,
                      }}
                    >
                      <MarkdownRenderer
                        content={draft.contentMd}
                        eventId={`drawer_draft_${draft.id}`}
                        theme={theme}
                      />
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {isScoped ? (
                        <>
                          <button
                            type="button"
                            className="ui-btn ui-btn-primary ui-btn-xs"
                            disabled={isBusy}
                            onClick={() => void handleReviewDraft(draft.id, true, "bot")}
                          >
                            <CheckCircle2 size={12} />
                            <span>批准归入私有库</span>
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            disabled={isBusy}
                            onClick={() => void handleReviewDraft(draft.id, true, "global")}
                          >
                            <Globe size={12} />
                            <span>提升为全局</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-xs"
                          disabled={isBusy}
                          onClick={() => void handleReviewDraft(draft.id, true)}
                        >
                          <CheckCircle2 size={12} />
                          <span>批准并提交 Git</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => void handleReviewDraft(draft.id, false)}
                      >
                        <XCircle size={12} />
                        <span>驳回</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {/* Terminal Agent Attention */}
          {showTerminals && (
            <section
              data-testid="drawer-terminals-section"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <Terminal size={14} color="var(--status-warn)" />
                <span>终端 Agent 待回复 ({terminalAttention.length})</span>
              </div>
              {terminalAttention.map((item) => {
                const stateMeta = getTerminalAttentionStateMeta(item.state);
                const targetNode = nodeById.get(item.nodeId);
                const nodeLabel =
                  item.nodeName || (targetNode ? formatNodeDisplay(targetNode) : item.nodeId);
                const terminalLabel = item.terminalName || item.terminalAddress;
                const draft = replyDraftById[item.id] ?? "";
                const isBusy = busyId === `terminal:${item.id}`;
                return (
                  <div
                    key={item.id}
                    data-testid="drawer-terminal-card"
                    style={{
                      border: "1px solid var(--status-warn)",
                      borderRadius: "var(--radius-md)",
                      padding: 12,
                      background: "var(--status-warn-bg)",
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
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className={`ui-badge ${stateMeta.badgeClass}`.trim()}>
                          {stateMeta.label}
                        </span>
                        {item.agentKind && (
                          <span className="ui-badge ui-badge-accent mono">{item.agentKind}</span>
                        )}
                        <strong className="mono" style={{ fontSize: 12.5 }}>
                          {terminalLabel}
                        </strong>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {nodeLabel}
                        </span>
                      </div>
                      {onOpenTerminal && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => {
                            onClose();
                            onOpenTerminal({
                              nodeId: item.nodeId,
                              terminalName: terminalLabel,
                              terminalAddress: item.terminalAddress,
                              cwd: item.cwd,
                            });
                          }}
                        >
                          <Terminal size={11} />
                          <span>跳入终端</span>
                        </button>
                      )}
                    </div>

                    {item.snippet && (
                      <pre
                        className="mono"
                        style={{
                          margin: 0,
                          padding: "7px 9px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-surface)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 11.5,
                          maxHeight: 130,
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
                        if (terminalIme.isRecentlyComposing()) return;
                        void handleReplyTerminal(item);
                      }}
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <input
                        type="text"
                        className="ui-input mono"
                        placeholder="输入回复发送到终端..."
                        value={draft}
                        disabled={isBusy}
                        onChange={(e) =>
                          setReplyDraftById((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        {...terminalIme.compositionProps}
                        onKeyDown={(e) => {
                          terminalIme.blockPostCompositionFormEnter(e);
                        }}
                        style={{ flex: 1, fontSize: 12, padding: "5px 9px" }}
                      />
                      <button
                        type="submit"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={isBusy || !draft.trim()}
                      >
                        {isBusy ? <Loader2 size={12} className="nous-spin" /> : <Send size={12} />}
                        <span>回复</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => void handleDismissTerminal(item)}
                      >
                        <BellOff size={12} />
                        <span>忽略</span>
                      </button>
                    </form>
                  </div>
                );
              })}
            </section>
          )}

          {/* Offline Nodes & Failed Jobs Alerts */}
          {showAlerts && (
            <section
              data-testid="drawer-alerts-section"
              style={{ display: "flex", flexDirection: "column", gap: 8 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <AlertTriangle size={14} color="var(--status-danger)" />
                <span>节点与任务告警 ({alertsCount})</span>
              </div>

              {showNodes &&
                offlineNodes.map((n) => (
                <div
                  key={n.id}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    padding: "9px 12px",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5, display: "flex", alignItems: "center", gap: 5 }}>
                      <ServerOff size={12} color="var(--status-danger)" />
                      <span>{formatNodeDisplay(n)}</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      离线 · 最后心跳 {formatRelativeTime(n.lastHeartbeat)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 5 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={busyId === `offline:${n.id}`}
                      onClick={() => void handleDismissOffline(n)}
                    >
                      <BellOff size={11} />
                      <span>忽略</span>
                    </button>
                    {onOpenNodes && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-xs"
                        onClick={() => {
                          onClose();
                          onOpenNodes();
                        }}
                      >
                        查看节点
                      </button>
                    )}
                  </div>
                </div>
              ))}

              {showFailed &&
                failedJobs.slice(0, 6).map((job) => (
                <div
                  key={job.jobId}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-md)",
                    padding: "9px 12px",
                    background: "var(--bg-surface)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                      {botById.get(job.botId)?.name ?? job.botId} · {job.sessionTitle || job.sessionId}
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--status-danger)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {job.errorText || "执行异常中断"}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 5 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={busyId === `job:${job.jobId}`}
                      onClick={() => void handleRetryJob(job)}
                    >
                      <RotateCcw size={11} />
                      <span>重试</span>
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-xs"
                      onClick={() => {
                        onClose();
                        onOpenSession(job.sessionId);
                      }}
                    >
                      会话
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={busyId === `job:${job.jobId}`}
                      onClick={() => void handleDismissJob(job.jobId)}
                    >
                      <Check size={11} />
                      <span>忽略</span>
                    </button>
                  </div>
                </div>
              ))}
            </section>
          )}
        </div>
      </aside>
    </>
  );
}
