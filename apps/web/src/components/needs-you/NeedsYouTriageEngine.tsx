import { useEffect, useMemo, useRef, useState } from "react";
import {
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
  Loader2,
  RotateCcw,
  Send,
  ServerOff,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import {
  formatNodeDisplay,
  formatRelativeTime,
  refreshArtifactDownloadUrl,
  type ApprovalDecision,
  type BotSummary,
  type BrowserTakeoverRecord,
  type DecisionRequestRecord,
  type FailedJobRecord,
  type InboxPayload,
  type NodeSummary,
  type PendingApprovalRecord,
  type SkillDraftRecord,
  type TerminalAttentionRecord,
} from "../../lib/api.js";
import {
  getTakeoverStatusMeta,
  resolveTakeoverThumbnailUrl,
  type BrowserTakeoverRouteParams,
} from "../../lib/browser-takeover-ux.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { OPEN_INSPECTOR_TAB_EVENT } from "../../hooks/useAppShellEvents.js";
import { dispatchOpenSidechat } from "../inspector/sidechat-helpers.js";
import { DecisionCard } from "../DecisionCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  buildQuickCapturePrefillFromApproval,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import { BrowserTakeoverCard } from "../conversation/BrowserTakeoverCard.js";
import {
  shouldShowGrantScopeHint,
  StructuredApprovalCard,
} from "../conversation/StructuredApprovalCard.js";
import {
  buildVisibleNeedsYouFilterTabs,
  describeApprovalRiskSummary,
  getTerminalAttentionStateMeta,
  hasExternalModalOverDrawer,
  partitionSoftAndHardL2Approvals,
  resolveEffectiveNeedsYouFilter,
  resolveNeedsYouTriageShortcut,
  stepNeedsYouTriageIndex,
  toApprovalCardItem,
  toTakeoverCardItem,
  type NeedsYouDrawerFilter,
  type NeedsYouTriageCardEntry,
  type TerminalAttentionTarget,
} from "./helpers.js";
import { useNeedsYouActions } from "./useNeedsYouActions.js";
import "../../styles/views-v2.css";
import "../../styles/shell-craft3.css";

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

export interface NeedsYouTriageEngineProps {
  mode: "full" | "drawer";
  hubUrl: string;
  inbox: InboxPayload | null;
  bots: BotSummary[];
  nodes?: NodeSummary[];
  theme?: "light" | "dark";
  initialFilter?: NeedsYouDrawerFilter;
  /** Container ref used to scroll focused triage card into view & detect foreground modals. */
  containerRef?: React.RefObject<HTMLElement | null>;
  /** True when an external modal (e.g. QuickKnowledgeCaptureModal) is open above the surface. */
  modalOpen?: boolean;
  /** Enable keyboard triage shortcuts (`[`/`]`/`J`/`K`, `Y`, `A`, `N`, `1`-`9`, `O`). */
  keyboardEnabled?: boolean;
  /** Drawer-mode optional close callback invoked on Escape / navigation. */
  onCloseDrawer?: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenBrowserTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onOpenTerminal?: (target: TerminalAttentionTarget) => void;
  onOpenNodes?: () => void;
  onRefresh?: () => void;
  onQuickCapture?: (prefill: QuickKnowledgeCapturePrefill) => void;
  /** Optional custom empty state slot (used by full view for onboarding & recent sessions). */
  emptyStateSlot?: React.ReactNode;
  /** Optional slot rendered above the filter bar (e.g. 0-bot banner in full view). */
  topBannerSlot?: React.ReactNode;
  /** Optional override handlers for unit tests / custom integrations. */
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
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
 * Canonical NeedsYou Triage Engine shared by BOTH `NeedsYouView` (`mode="full"`) and
 * `NeedsYouDrawer` (`mode="drawer"`).
 *
 * Features Craft 3.0 left accent rails, human-readable risk summaries, 1-click Soft L2 Batch
 * Approve (strictly excluding ALL Hard L2 items), and keyboard triage shortcuts
 * (`[`/`]` navigate, `Y` approve once, `A` approve session for Soft L2 only, `N` deny,
 * `1`–`9` pick decision option, `O` open session — disabled in inputs/textareas).
 */
export function NeedsYouTriageEngine({
  mode,
  hubUrl,
  inbox,
  bots,
  nodes = [],
  theme = "light",
  initialFilter = "all",
  containerRef,
  modalOpen = false,
  keyboardEnabled = true,
  onCloseDrawer,
  onOpenSession,
  onOpenBrowserTakeover,
  onOpenTerminal,
  onOpenNodes,
  onRefresh,
  onQuickCapture,
  emptyStateSlot,
  topBannerSlot,
  onResolveApproval,
  onAnswerDecision,
  onDismissDecision,
  onCancelTakeover,
  onReviewDraft,
  onReplyTerminalAttention,
  onDismissTerminalAttention,
}: NeedsYouTriageEngineProps) {
  const isDrawer = mode === "drawer";
  const prefix = isDrawer ? "drawer" : "needs-you";

  const [filter, setFilter] = useState<NeedsYouDrawerFilter>(initialFilter);
  const [showAllFailed, setShowAllFailed] = useState(false);
  const [focusedCardIdx, setFocusedCardIdx] = useState<number>(-1);
  const localRootRef = useRef<HTMLDivElement | null>(null);
  const terminalIme = useImeCompositionGuard();

  const actions = useNeedsYouActions({
    hubUrl,
    sourceLabel: isDrawer ? "owner-drawer" : "owner-cockpit",
    onRefresh,
    onResolveApproval,
    onAnswerDecision,
    onDismissDecision,
    onCancelTakeover,
    onReviewDraft,
    onReplyTerminalAttention,
    onDismissTerminalAttention,
  });

  // Forward action-initiated quick-capture prefills (e.g. toast action on reject) to parent shell
  useEffect(() => {
    if (actions.capturePrefill && onQuickCapture) {
      onQuickCapture(actions.capturePrefill);
      actions.setCapturePrefill(null);
    }
  }, [actions.capturePrefill, onQuickCapture, actions]);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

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

  const { softApprovals, hardApprovals } = useMemo(
    () => partitionSoftAndHardL2Approvals(approvals),
    [approvals],
  );

  const failedCap = isDrawer ? 6 : 8;
  const visibleFailedJobs = useMemo(
    () => (showAllFailed ? failedJobs : failedJobs.slice(0, failedCap)),
    [showAllFailed, failedJobs, failedCap],
  );

  const showDecisions =
    (effectiveFilter === "all" || effectiveFilter === "decisions") && decisions.length > 0;
  const showApprovals =
    (effectiveFilter === "all" || effectiveFilter === "approvals") && approvals.length > 0;
  const showTakeovers =
    (effectiveFilter === "all" || effectiveFilter === "takeovers") && takeovers.length > 0;
  const showDrafts =
    (effectiveFilter === "all" || effectiveFilter === "drafts") && drafts.length > 0;
  const showTerminals =
    (effectiveFilter === "all" || effectiveFilter === "terminals") && terminalAttention.length > 0;
  const showNodes =
    (effectiveFilter === "all" || effectiveFilter === "nodes" || effectiveFilter === "alerts") &&
    offlineNodes.length > 0;
  const showFailed =
    (effectiveFilter === "all" || effectiveFilter === "failed" || effectiveFilter === "alerts") &&
    failedJobs.length > 0;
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

  const triageCards = useMemo<NeedsYouTriageCardEntry[]>(() => {
    const list: NeedsYouTriageCardEntry[] = [];
    if (showDecisions) {
      for (const decision of decisions) {
        list.push({
          kind: "decision",
          key: `decision:${decision.id}`,
          sessionId: decision.sessionId,
          decision,
        });
      }
    }
    if (showApprovals) {
      for (const approval of approvals) {
        list.push({
          kind: "approval",
          key: `approval:${approval.approvalId}`,
          sessionId: approval.sessionId,
          approval,
        });
      }
    }
    if (showTakeovers) {
      for (const item of takeovers) {
        list.push({
          kind: "takeover",
          key: `takeover:${item.id}`,
          sessionId: item.sessionId,
          takeoverId: item.id,
        });
      }
    }
    if (showDrafts) {
      for (const draft of drafts) {
        list.push({
          kind: "draft",
          key: `draft:${draft.id}`,
          sessionId: draft.sourceSession,
          draftId: draft.id,
        });
      }
    }
    if (showTerminals) {
      for (const item of terminalAttention) {
        list.push({ kind: "terminal", key: `terminal:${item.id}`, terminalId: item.id });
      }
    }
    if (showNodes) {
      for (const n of offlineNodes) {
        list.push({ kind: "node", key: `node:${n.id}`, nodeId: n.id });
      }
    }
    if (showFailed) {
      for (const job of visibleFailedJobs) {
        list.push({
          kind: "job",
          key: `job:${job.jobId}`,
          sessionId: job.sessionId,
          jobId: job.jobId,
        });
      }
    }
    return list;
  }, [
    showDecisions,
    decisions,
    showApprovals,
    approvals,
    showTakeovers,
    takeovers,
    showDrafts,
    drafts,
    showTerminals,
    terminalAttention,
    showNodes,
    offlineNodes,
    showFailed,
    visibleFailedJobs,
  ]);

  const triageCardsRef = useRef(triageCards);
  triageCardsRef.current = triageCards;
  const focusedCardIdxRef = useRef(focusedCardIdx);
  focusedCardIdxRef.current = focusedCardIdx;

  // Clamp focused index when items resolve
  useEffect(() => {
    if (focusedCardIdx >= triageCards.length) {
      setFocusedCardIdx(triageCards.length > 0 ? triageCards.length - 1 : -1);
    }
  }, [focusedCardIdx, triageCards.length]);

  // Scroll focused card into view
  useEffect(() => {
    if (focusedCardIdx < 0) return;
    const key = triageCards[focusedCardIdx]?.key;
    const rootEl = containerRef?.current ?? localRootRef.current;
    if (!key || !rootEl) return;
    const el = rootEl.querySelector<HTMLElement>(`[data-triage-key="${key}"]`);
    el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [focusedCardIdx, triageCards, containerRef]);

  // Unified Keyboard Triage Listener (`[`/`]`/`J`/`K`, `Y`, `A` Soft L2 only, `N`, `1`-`9`, `O`)
  useEffect(() => {
    if (!keyboardEnabled || modalOpen || allClear || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const hostEl = containerRef?.current ?? localRootRef.current;
      if (hasExternalModalOverDrawer(hostEl, modalOpen)) return;

      const intent = resolveNeedsYouTriageShortcut(e, {
        cards: triageCardsRef.current,
        focusedIndex: focusedCardIdxRef.current,
        activeElement: typeof document !== "undefined" ? document.activeElement : null,
      });
      if (!intent) return;

      e.preventDefault();
      if (intent.type === "step") {
        setFocusedCardIdx((prev) =>
          stepNeedsYouTriageIndex(prev, triageCardsRef.current.length, intent.direction),
        );
      } else if (intent.type === "open_session") {
        const cards = triageCardsRef.current;
        const idx = focusedCardIdxRef.current >= 0 ? focusedCardIdxRef.current : 0;
        const card = cards[idx];
        const sid = card && "sessionId" in card ? card.sessionId : undefined;
        if (sid) {
          const sidechatMeta =
            card?.kind === "approval"
              ? { edgeKind: card.approval.edgeKind, parentSessionId: card.approval.parentSessionId }
              : card?.kind === "decision"
                ? { edgeKind: card.decision.edgeKind, parentSessionId: card.decision.parentSessionId }
                : undefined;
          openSessionClean(sid, sidechatMeta);
        }
      } else if (intent.type === "approve_once") {
        void actions.handleResolveApproval(
          intent.approval.approvalId,
          intent.approval.sessionId,
          "allow_once",
          intent.approval,
        );
      } else if (intent.type === "approve_session") {
        void actions.handleResolveApproval(
          intent.approval.approvalId,
          intent.approval.sessionId,
          "allow_session",
          intent.approval,
        );
      } else if (intent.type === "deny_approval") {
        void actions.handleResolveApproval(
          intent.approval.approvalId,
          intent.approval.sessionId,
          "reject",
          intent.approval,
        );
      } else if (intent.type === "pick_decision_option") {
        void actions.handleAnswerDecision(intent.decision.id, {
          selectedOptionIds: [intent.optionId],
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    keyboardEnabled,
    modalOpen,
    allClear,
    containerRef,
    onCloseDrawer,
    onOpenSession,
    actions,
  ]);

  const focusedCardKey = focusedCardIdx >= 0 ? (triageCards[focusedCardIdx]?.key ?? null) : null;
  const tabs = buildVisibleNeedsYouFilterTabs(filterCounts);
  const openSessionClean = (
    sid: string,
    sidechatMeta?: { edgeKind?: string | null; parentSessionId?: string | null },
  ) => {
    onCloseDrawer?.();
    if (sidechatMeta?.edgeKind === "sidechat" && sidechatMeta.parentSessionId) {
      const parentId = sidechatMeta.parentSessionId;
      onOpenSession(parentId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(OPEN_INSPECTOR_TAB_EVENT, {
            detail: { tab: "sidechat", sessionId: parentId },
          }),
        );
      }
      dispatchOpenSidechat({
        parentSessionId: parentId,
        sidechatId: sid,
        focusComposer: false,
      });
      return;
    }
    onOpenSession(sid);
  };

  return (
    <div
      ref={localRootRef}
      data-testid={`${prefix}-triage-engine`}
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
      }}
    >
      {/* Unified Filter Bar (pinned in drawer, inline in full view; hidden on Inbox-Zero) */}
      {isDrawer && !allClear && tabs.length > 0 && (
        <div
          data-testid="drawer-filter-bar"
          style={{
            padding: "8px 14px",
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
                    aria-selected={effectiveFilter === tab.id}
                    data-testid={`drawer-filter-${tab.id}`}
                    className="nous-segmented-item"
                    data-active={effectiveFilter === tab.id}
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

      {/* Scrollable Triage Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: isDrawer ? "14px 14px 24px" : "18px 24px 28px",
        }}
      >
        <div
          style={{
            maxWidth: isDrawer ? undefined : 880,
            margin: isDrawer ? undefined : "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: isDrawer ? 14 : 18,
          }}
        >
          {!isDrawer && (
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>
              统一聚合全部节点的待你决策卡片、浏览器待接管、终端 Agent 待回复、L2 审批、Agent 自沉淀知识提案、离线节点与异常任务。
            </p>
          )}

          {!isDrawer && !allClear && tabs.length > 0 && (
            <div className="nous-scroll-tabs-wrap" data-testid="needs-you-filter-bar">
              <div className="nous-scroll-tabs" style={{ paddingRight: 16 }}>
                <div className="nous-segmented" role="tablist" aria-label="事项分类筛选">
                  {tabs.map((tab) => (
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

          {topBannerSlot}

          {allClear &&
            (emptyStateSlot ?? (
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
            ))}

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

          {/* Section 1: Pending Decisions */}
          {showDecisions && (
            <section
              data-testid={isDrawer ? "drawer-decisions-section" : "needs-you-decisions-section"}
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <HelpCircle size={14} color="var(--accent-primary)" />
                <span>待你决策 ({decisions.length})</span>
              </div>
              {decisions.map((item) => {
                const botLabel =
                  item.botName || botById.get(item.botId)?.name || item.botId || "Bot";
                const tKey = `decision:${item.id}`;
                return (
                  <div
                    key={item.id}
                    data-triage-card="true"
                    data-triage-key={tKey}
                    data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                  >
                    <DecisionCard
                      theme={theme}
                      busy={actions.busyId === `decision:${item.id}`}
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
                      onOpenSession={(sid) =>
                        openSessionClean(sid, {
                          edgeKind: item.edgeKind,
                          parentSessionId: item.parentSessionId,
                        })
                      }
                      onAnswer={(id, payload) => void actions.handleAnswerDecision(id, payload)}
                      onDismiss={(id) => void actions.handleDismissDecision(id)}
                    />
                  </div>
                );
              })}
            </section>
          )}

          {/* Section 2: Pending L2 Approvals + 1-click Soft L2 Batch Approve (strictly excludes Hard L2!) */}
          {showApprovals && (
            <section
              data-testid={isDrawer ? "drawer-approvals-section" : "needs-you-approvals-section"}
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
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
                <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                  <ShieldAlert size={14} color="var(--status-warn)" />
                  <span>L2 人工审批 ({approvals.length})</span>
                </div>
              </div>

              {/* 1-click Soft L2 Batch Approve Bar (HARD INVARIANT: strictly excludes ALL Hard L2 items) */}
              {softApprovals.length > 0 && (
                <div className="nous-triage-batch-bar" data-testid="needs-you-batch-approve-bar">
                  <div style={{ fontSize: 12, color: "var(--text-secondary)", minWidth: 0, flex: "1 1 200px" }}>
                    <strong>{softApprovals.length} 项常规审批 (Soft L2)</strong> 支持一键批量放行
                    {hardApprovals.length > 0 && (
                      <span style={{ color: "var(--status-danger)", marginLeft: 6 }}>
                        · 已自动排除 {hardApprovals.length} 项高危必审 (Hard L2)
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    data-testid="needs-you-batch-approve-soft-l2-btn"
                    className="ui-btn ui-btn-selected ui-btn-xs"
                    disabled={actions.batchApprovingSoftL2}
                    onClick={() => void actions.handleBatchApproveSoftL2(approvals)}
                  >
                    {actions.batchApprovingSoftL2 ? (
                      <Loader2 size={12} className="nous-spin" />
                    ) : (
                      <CheckCheck size={12} />
                    )}
                    <span>
                      {actions.batchApprovingSoftL2
                        ? "批量放行中..."
                        : `一键放行 ${softApprovals.length} 项常规审批`}
                    </span>
                  </button>
                </div>
              )}

              {approvals.map((item) => {
                const botLabel = botById.get(item.botId)?.name ?? item.botId;
                const tKey = `approval:${item.approvalId}`;
                const risk = describeApprovalRiskSummary(item);
                const snippet = item.matchedSnippet?.trim() || "";
                const commandPreview = item.commandPreview?.trim() || "";
                const showSeparateCommand = Boolean(commandPreview && commandPreview !== snippet);
                const isBusy = actions.busyId === `approval:${item.approvalId}`;

                if (isDrawer) {
                  return (
                    <div
                      key={item.approvalId}
                      data-testid="drawer-approval-item"
                      data-triage-card="true"
                      data-triage-key={tKey}
                      data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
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
                          {item.edgeKind === "sidechat" && (
                            <span className="ui-badge ui-badge-accent" data-testid="needs-you-sidechat-badge">
                              旁聊
                            </span>
                          )}
                          {item.sessionTitle && (
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {item.sessionTitle}
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() =>
                            openSessionClean(item.sessionId, {
                              edgeKind: item.edgeKind,
                              parentSessionId: item.parentSessionId,
                            })
                          }
                        >
                          <span>{item.edgeKind === "sidechat" && item.parentSessionId ? "打开旁聊" : "进入会话"}</span>
                          <ArrowUpRight size={11} />
                        </button>
                      </div>
                      <StructuredApprovalCard
                        approval={toApprovalCardItem(item)}
                        isCancelled={false}
                        onResolve={(id, decision) =>
                          void actions.handleResolveApproval(id, item.sessionId, decision, item)
                        }
                        onQuickCapture={(_appr, opts) =>
                          onQuickCapture?.(
                            buildQuickCapturePrefillFromApproval(item, { rejected: opts?.rejected }),
                          )
                        }
                      />
                    </div>
                  );
                }

                return (
                  <div
                    key={item.approvalId}
                    data-testid="needs-you-approval-card"
                    data-triage-card="true"
                    data-triage-key={tKey}
                    data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                    data-risk-tier={risk.isHardL2 ? "hard_l2" : "soft_l2"}
                    className={`nous-triage-card ${risk.isHardL2 ? "nous-triage-rail-danger" : "nous-triage-rail-warn"}`}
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
                        <strong style={{ fontSize: 13.5 }}>{item.toolName}</strong>
                        <span
                          className={`ui-badge ${risk.isHardL2 ? "ui-badge-danger" : "ui-badge-warn"}`}
                          data-testid="approval-risk-tier"
                        >
                          {risk.isHardL2 ? "高危必审" : "常规审批"}
                        </span>
                        <span className="ui-badge">{botLabel}</span>
                        {item.edgeKind === "sidechat" && (
                          <span className="ui-badge ui-badge-accent" data-testid="needs-you-sidechat-badge">
                            旁聊
                          </span>
                        )}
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
                          <span className="ui-badge mono" data-testid="approval-scope-hint" title="授权作用域提示">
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
                        onClick={() =>
                          openSessionClean(item.sessionId, {
                            edgeKind: item.edgeKind,
                            parentSessionId: item.parentSessionId,
                          })
                        }
                      >
                        <span>{item.edgeKind === "sidechat" && item.parentSessionId ? "打开旁聊" : "进入会话"}</span>
                        <ArrowUpRight size={12} />
                      </button>
                    </div>

                    {item.summary && <div style={{ fontSize: 13 }}>{item.summary}</div>}

                    <div className="nous-triage-risk-summary" data-testid="approval-risk-summary">
                      {risk.explanation}
                    </div>

                    {snippet && (
                      <div
                        data-testid="approval-matched-snippet"
                        style={{
                          borderRadius: "var(--radius-sm)",
                          border: "1px solid var(--border-hairline)",
                          borderLeft: "3px solid var(--status-danger)",
                          background: "var(--bg-subtle)",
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
                          background: "var(--bg-subtle)",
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
                        disabled={isBusy}
                        onClick={() =>
                          void actions.handleResolveApproval(item.approvalId, item.sessionId, "allow_once", item)
                        }
                      >
                        仅本次允许 <kbd className="nous-kbd" style={{ marginLeft: 4 }}>Y</kbd>
                      </button>
                      {!risk.isHardL2 && (
                        <>
                          <button
                            type="button"
                            className="ui-btn ui-btn-sm"
                            data-testid="approval-allow-session-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void actions.handleResolveApproval(
                                item.approvalId,
                                item.sessionId,
                                "allow_session",
                                item,
                              )
                            }
                          >
                            {item.matchedRule ? `本会话允许同类（${item.matchedRule}）` : "本会话允许同类"}
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-sm"
                            data-testid="approval-allow-tree-btn"
                            disabled={isBusy}
                            onClick={() =>
                              void actions.handleResolveApproval(
                                item.approvalId,
                                item.sessionId,
                                "allow_tree",
                                item,
                              )
                            }
                          >
                            本任务树允许
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger ui-btn-sm"
                        disabled={isBusy}
                        onClick={() =>
                          void actions.handleResolveApproval(item.approvalId, item.sessionId, "reject", item)
                        }
                      >
                        拒绝
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        data-testid="approval-quick-capture-btn"
                        title="将此审批规则沉淀为现态记忆卡片或运行时硬红线草案"
                        onClick={() =>
                          onQuickCapture?.(buildQuickCapturePrefillFromApproval(item, { rejected: false }))
                        }
                      >
                        <BookmarkPlus size={12} />
                        <span>沉淀规则 / 记忆</span>
                      </button>
                      {risk.isHardL2 && (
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

          {/* Section 3: Pending Browser Takeovers */}
          {showTakeovers && (
            <section
              data-testid={isDrawer ? "drawer-takeovers-section" : "needs-you-takeovers-section"}
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <Globe size={14} color="var(--status-warn)" />
                <span>{isDrawer ? `浏览器待接管 (${takeovers.length})` : `待你接管 (${takeovers.length})`}</span>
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
                const tKey = `takeover:${item.id}`;

                if (isDrawer) {
                  return (
                    <div
                      key={item.id}
                      data-testid="drawer-takeover-item"
                      data-triage-card="true"
                      data-triage-key={tKey}
                      data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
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
                          onClick={() => openSessionClean(item.sessionId)}
                        >
                          <span>进入会话</span>
                          <ArrowUpRight size={11} />
                        </button>
                      </div>
                      <BrowserTakeoverCard
                        hubUrl={hubUrl}
                        takeover={toTakeoverCardItem(item)}
                        nodeLabel={nodeLabel}
                        cancelling={actions.busyId === `takeover:${item.id}`}
                        onTakeover={(params) => {
                          onCloseDrawer?.();
                          onOpenBrowserTakeover?.(params);
                        }}
                        onCancel={(id) => void actions.handleCancelTakeover(id)}
                      />
                    </div>
                  );
                }

                return (
                  <div
                    key={item.id}
                    data-testid="needs-you-takeover-card"
                    data-triage-card="true"
                    data-triage-key={tKey}
                    data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                    className="nous-triage-card nous-triage-rail-warn"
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
                        onClick={() => openSessionClean(item.sessionId)}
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
                        disabled={actions.busyId === `takeover:${item.id}`}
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
                        disabled={actions.busyId === `takeover:${item.id}`}
                        onClick={() => void actions.handleCancelTakeover(item.id)}
                      >
                        <span>{actions.busyId === `takeover:${item.id}` ? "取消中..." : "取消接管"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {/* Section 4: Terminal Agent Attention */}
          {showTerminals && (
            <section
              data-testid={isDrawer ? "drawer-terminals-section" : "needs-you-terminal-attention-section"}
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                <Terminal size={14} color="var(--status-warn)" />
                <span>终端 Agent 待回复 (Terminal Attention · {terminalAttention.length})</span>
              </div>
              {terminalAttention.map((item) => {
                const stateMeta = getTerminalAttentionStateMeta(item.state);
                const targetNode = nodeById.get(item.nodeId);
                const nodeLabel =
                  item.nodeName || (targetNode ? formatNodeDisplay(targetNode) : item.nodeId);
                const terminalLabel = item.terminalName || item.terminalAddress;
                const draft = actions.replyDraftById[item.id] ?? "";
                const isBusy = actions.busyId === `terminal:${item.id}`;
                const isDanger = item.state === "needs_approval" || item.state === "errored";
                const tKey = `terminal:${item.id}`;

                return (
                  <div
                    key={item.id}
                    data-testid={isDrawer ? "drawer-terminal-card" : "needs-you-terminal-attention-card"}
                    data-triage-card="true"
                    data-triage-key={tKey}
                    data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                    className={`nous-triage-card ${isDanger ? "nous-triage-rail-danger" : "nous-triage-rail-warn"}`}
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
                        <strong className="mono" style={{ fontSize: 12.5 }}>
                          {terminalLabel}
                        </strong>
                        {typeof item.turn === "number" && (
                          <span className="ui-badge mono" data-testid="terminal-attention-turn-badge">
                            Turn #{item.turn}
                          </span>
                        )}
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {nodeLabel} · {formatRelativeTime(item.lastSeenAt)}
                        </span>
                      </div>
                      {onOpenTerminal && (
                        <button
                          type="button"
                          data-testid={isDrawer ? "drawer-open-terminal-btn" : "needs-you-open-terminal-btn"}
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          onClick={() => {
                            onCloseDrawer?.();
                            onOpenTerminal({
                              nodeId: item.nodeId,
                              terminalName: terminalLabel,
                              terminalAddress: item.terminalAddress,
                              cwd: item.cwd,
                            });
                          }}
                        >
                          <Terminal size={11} />
                          <span>{isDrawer ? "打开终端" : "跳入终端"}</span>
                          <ArrowUpRight size={11} />
                        </button>
                      )}
                    </div>

                    {item.cwd && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 11,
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
                          padding: "7px 9px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-subtle)",
                          border: "1px solid var(--border-hairline)",
                          fontSize: 11.5,
                          maxHeight: 150,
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
                        void actions.handleReplyTerminal(item);
                      }}
                      style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
                    >
                      <input
                        type="text"
                        className="ui-input mono"
                        data-testid="terminal-attention-reply-input"
                        placeholder="输入回复发送到该终端（如 y / 确认方案 / 具体指令）..."
                        value={draft}
                        disabled={isBusy}
                        onChange={(e) =>
                          actions.setReplyDraftById((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        {...terminalIme.compositionProps}
                        onKeyDown={(e) => {
                          terminalIme.blockPostCompositionFormEnter(e);
                        }}
                        style={{ flex: "1 1 200px", fontSize: 12, padding: "5px 9px" }}
                      />
                      <button
                        type="submit"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={isBusy || !draft.trim()}
                      >
                        {isBusy ? <Loader2 size={12} className="nous-spin" /> : <Send size={12} />}
                        <span>{isBusy ? "发送中..." : "发送回复"}</span>
                      </button>
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => void actions.handleDismissTerminal(item)}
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

          {/* Section 5: Knowledge Evolution Drafts */}
          {showDrafts && (
            <section
              data-testid={isDrawer ? "drawer-drafts-section" : "needs-you-drafts-section"}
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
                const isBusy = actions.busyId === `draft:${draft.id}`;
                const tKey = `draft:${draft.id}`;

                return (
                  <div
                    key={draft.id}
                    data-testid={isDrawer ? "drawer-draft-card" : "needs-you-draft-card"}
                    data-triage-card="true"
                    data-triage-key={tKey}
                    data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                    className="nous-triage-card nous-triage-rail-accent"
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
                            onClick={() => openSessionClean(draft.sourceSession)}
                          >
                            <span>会话</span>
                            <ArrowUpRight size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    {(draft.qualityReport || draft.draftMode === "patch") && (
                      <div
                        data-testid="draft-quality-report"
                        style={{
                          padding: "7px 9px",
                          borderRadius: "var(--radius-sm)",
                          background: "var(--bg-canvas)",
                          border: "1px solid var(--border-hairline)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                          fontSize: 11.5,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          {draft.qualityReport && (
                            <span
                              className={`ui-badge ${draft.qualityReport.passed ? "ui-badge-ok" : "ui-badge-danger"}`}
                            >
                              {draft.qualityReport.passed ? "6-Gate Passed" : "Gate Rejected"}
                            </span>
                          )}
                          {draft.draftMode === "patch" && (
                            <span className="ui-badge ui-badge-warn">
                              Patch{draft.targetSkillName ? `: ${draft.targetSkillName}` : ""}
                            </span>
                          )}
                          {draft.qualityReport?.shadowReplay && (
                            <span className="ui-badge mono">
                              TP {Math.round(draft.qualityReport.shadowReplay.tpRecall * 100)}% · FP{" "}
                              {Math.round(draft.qualityReport.shadowReplay.fpRate * 100)}%
                            </span>
                          )}
                          {draft.qualityReport?.sourceSessions && draft.qualityReport.sourceSessions.length > 0 && (
                            <span className="ui-badge mono">
                              {draft.qualityReport.sourceSessions.length} sessions
                            </span>
                          )}
                        </div>
                        {draft.qualityReport?.unifiedDiff && (
                          <pre
                            className="mono"
                            style={{
                              margin: 0,
                              maxHeight: 110,
                              overflow: "auto",
                              fontSize: 11,
                              padding: 6,
                              borderRadius: "var(--radius-sm)",
                              background: "var(--bg-subtle)",
                              whiteSpace: "pre-wrap",
                            }}
                          >
                            {draft.qualityReport.unifiedDiff}
                          </pre>
                        )}
                      </div>
                    )}

                    <div
                      style={{
                        maxHeight: isDrawer ? 160 : 240,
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
                        eventId={`${prefix}_draft_${draft.id}`}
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
                            onClick={() => void actions.handleReviewDraft(draft.id, true, "bot")}
                          >
                            <CheckCircle2 size={12} />
                            <span>批准归入该 Bot 私有库</span>
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            disabled={isBusy}
                            onClick={() => void actions.handleReviewDraft(draft.id, true, "global")}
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
                          onClick={() => void actions.handleReviewDraft(draft.id, true)}
                        >
                          <CheckCircle2 size={12} />
                          <span>批准并提交 Git</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                        disabled={isBusy}
                        onClick={() => void actions.handleReviewDraft(draft.id, false)}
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

          {/* Section 6: Offline Nodes & Failed Jobs Alerts */}
          {showAlerts && (
            <section
              data-testid={isDrawer ? "drawer-alerts-section" : "needs-you-alerts-section"}
              style={{ display: "flex", flexDirection: "column", gap: 8 }}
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
                <div style={{ fontSize: 12.5, fontWeight: 650, display: "flex", alignItems: "center", gap: 6 }}>
                  <AlertTriangle size={14} color="var(--status-danger)" />
                  <span>节点与任务告警 ({alertsCount})</span>
                </div>
                {showFailed && failedJobs.length > 1 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-xs"
                    disabled={actions.dismissingAllFailed}
                    onClick={() =>
                      void actions.handleDismissAllFailedJobs(failedJobs.map((j) => j.jobId))
                    }
                  >
                    <CheckCheck size={12} />
                    <span>{actions.dismissingAllFailed ? "处理中..." : "忽略全部失败记录"}</span>
                  </button>
                )}
              </div>

              {showNodes &&
                offlineNodes.map((n) => {
                  const tKey = `node:${n.id}`;
                  return (
                    <div
                      key={n.id}
                      data-testid={isDrawer ? "drawer-offline-node-card" : "needs-you-offline-node-card"}
                      data-triage-card="true"
                      data-triage-key={tKey}
                      data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                      className="nous-triage-card nous-triage-rail-danger"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5, display: "flex", alignItems: "center", gap: 5 }}>
                          <ServerOff size={12} color="var(--status-danger)" />
                          <span>{formatNodeDisplay(n)}</span>
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          <span className="mono">{n.id}</span> · 离线 · 最后心跳 {formatRelativeTime(n.lastHeartbeat)}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          disabled={actions.busyId === `offline:${n.id}`}
                          onClick={() => void actions.handleDismissOfflineNode(n)}
                        >
                          <BellOff size={11} />
                          <span>忽略</span>
                        </button>
                        {onOpenNodes && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            onClick={() => {
                              onCloseDrawer?.();
                              onOpenNodes();
                            }}
                          >
                            查看节点
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

              {showFailed &&
                visibleFailedJobs.map((job) => {
                  const tKey = `job:${job.jobId}`;
                  const retrying = actions.retryingJobId === job.jobId;
                  return (
                    <div
                      key={job.jobId}
                      data-triage-card="true"
                      data-triage-key={tKey}
                      data-triage-focused={focusedCardKey === tKey ? "true" : "false"}
                      className="nous-triage-card nous-triage-rail-muted"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                          {botById.get(job.botId)?.name ?? job.botId} · {job.sessionTitle || job.sessionId}
                        </div>
                        <div
                          title={job.errorText || "执行异常中断"}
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
                      <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="ui-btn ui-btn-primary ui-btn-xs"
                          disabled={retrying || actions.busyId === `job:${job.jobId}` || actions.dismissingAllFailed}
                          onClick={() => void actions.handleRetryJob(job)}
                        >
                          {retrying ? <Loader2 size={11} className="nous-spin" /> : <RotateCcw size={11} />}
                          <span>{retrying ? "重试中..." : "重试"}</span>
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-xs"
                          onClick={() => openSessionClean(job.sessionId)}
                        >
                          会话
                        </button>
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          disabled={retrying || actions.busyId === `job:${job.jobId}` || actions.dismissingAllFailed}
                          onClick={() => void actions.handleDismissJob(job.jobId)}
                        >
                          <Check size={11} />
                          <span>忽略</span>
                        </button>
                      </div>
                    </div>
                  );
                })}

              {showFailed && failedJobs.length > failedCap && (
                <button
                  type="button"
                  data-testid={isDrawer ? "drawer-failed-jobs-toggle" : "needs-you-failed-jobs-toggle"}
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => setShowAllFailed((v) => !v)}
                >
                  {showAllFailed ? (
                    <>
                      <ChevronUp size={12} />
                      <span>收起失败任务</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={12} />
                      <span>展开全部 / 查看全部 ({failedJobs.length})</span>
                    </>
                  )}
                </button>
              )}
            </section>
          )}
        </div>
      </div>

      {/* Keyboard Triage Hint Footer */}
      {!allClear && (
        <div
          data-testid={isDrawer ? "drawer-keyboard-hint" : "needs-you-keyboard-hint"}
          className="nous-triage-kbd-bar mono"
        >
          <span>[ / ] 切换 · Y 放行 · A 常规会话放行 · N 拒绝 · 1-9 决策</span>
          <span>{isDrawer ? "O 会话 · Esc 关闭" : "O 打开会话"}</span>
        </div>
      )}
    </div>
  );
}
