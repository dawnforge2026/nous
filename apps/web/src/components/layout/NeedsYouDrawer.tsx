import { memo, useEffect, useRef, useState } from "react";
import { Inbox, Maximize2, RefreshCw, X } from "lucide-react";
import type {
  ApprovalDecision,
  BotSummary,
  InboxPayload,
  NodeSummary,
  TerminalAttentionRecord,
} from "../../lib/api.js";
import type { BrowserTakeoverRouteParams } from "../../lib/browser-takeover-ux.js";
import {
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import {
  dispatchDrawerApprovalResolve,
  dispatchDrawerDecisionAnswer,
  dispatchDrawerDraftReview,
  getDrawerFocusableElements,
  handleNeedsYouDrawerKeyDown,
  hasExternalModalOverDrawer,
  stepNeedsYouTriageIndex,
  type NeedsYouDrawerFilter,
  type NeedsYouDrawerKeyDownOptions,
  type TerminalAttentionTarget,
} from "../needs-you/helpers.js";
import { NeedsYouTriageEngine } from "../needs-you/NeedsYouTriageEngine.js";
import "../../styles/views-v2.css";
import "../../styles/shell-craft3.css";

export {
  dispatchDrawerApprovalResolve,
  dispatchDrawerDecisionAnswer,
  dispatchDrawerDraftReview,
  getDrawerFocusableElements,
  handleNeedsYouDrawerKeyDown,
  hasExternalModalOverDrawer,
  stepNeedsYouTriageIndex,
  type NeedsYouDrawerFilter,
  type NeedsYouDrawerKeyDownOptions,
};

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
 * Non-disruptive global slide-over Needs You Drawer powered by the shared `NeedsYouTriageEngine`
 * so the user can triage and resolve approvals, decisions, takeovers, drafts, and terminal
 * attentions without unmounting the active ConversationStage or losing scroll/composer drafts.
 */
function NeedsYouDrawerInner({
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
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closedByNavigationRef = useRef(false);

  const effectiveTotalCount = Math.max(
    inbox?.totalCount ?? 0,
    (inbox?.pendingDecisions?.length ?? 0) +
      (inbox?.pendingApprovals?.length ?? 0) +
      (inbox?.pendingTakeovers?.length ?? 0) +
      (inbox?.pendingDrafts?.length ?? 0) +
      (inbox?.pendingTerminalAttention?.length ?? 0) +
      (inbox?.offlineNodes?.length ?? 0) +
      (inbox?.failedJobs?.length ?? 0),
  );

  // Focus on open + restore previous focus on close/Escape
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (open) {
      closedByNavigationRef.current = false;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const rafId = window.requestAnimationFrame(() => {
        const container = dialogRef.current;
        if (!container) return;
        const focusables = getDrawerFocusableElements(container);
        if (focusables.length > 0) {
          focusables[0]!.focus();
        } else {
          container.focus();
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }
    if (!closedByNavigationRef.current && previousFocusRef.current) {
      const prevEl = previousFocusRef.current;
      previousFocusRef.current = null;
      window.requestAnimationFrame(() => {
        if (prevEl.isConnected) prevEl.focus();
      });
    } else {
      previousFocusRef.current = null;
    }
    return undefined;
  }, [open]);

  // Escape dismissal & Tab focus-trap (yields cleanly to foreground modals)
  const captureModalOpen = Boolean(capturePrefill);
  useEffect(() => {
    if (!open || captureModalOpen || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (hasExternalModalOverDrawer(dialogRef.current, captureModalOpen)) {
        return;
      }
      if (e.key === "Escape" || e.key === "Tab") {
        handleNeedsYouDrawerKeyDown(e, onClose, {
          container: dialogRef.current,
          activeElement: typeof document !== "undefined" ? document.activeElement : null,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, captureModalOpen, onClose]);

  if (!open) {
    return capturePrefill ? (
      <QuickKnowledgeCaptureModal
        open={true}
        hubUrl={hubUrl}
        prefill={capturePrefill}
        bots={bots}
        onClose={() => setCapturePrefill(null)}
        onSaved={onRefresh}
      />
    ) : null;
  }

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
        ref={dialogRef}
        tabIndex={-1}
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
          outline: "none",
        }}
      >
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
            <h2 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, whiteSpace: "nowrap" }}>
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
              onClick={() => {
                closedByNavigationRef.current = true;
                onExpandFullView();
              }}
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

        <NeedsYouTriageEngine
          mode="drawer"
          hubUrl={hubUrl}
          inbox={inbox}
          bots={bots}
          nodes={nodes}
          theme={theme}
          initialFilter={initialFilter}
          containerRef={dialogRef}
          modalOpen={captureModalOpen}
          keyboardEnabled={open}
          onCloseDrawer={() => {
            closedByNavigationRef.current = true;
            onClose();
          }}
          onOpenSession={onOpenSession}
          onOpenBrowserTakeover={onOpenBrowserTakeover}
          onOpenTerminal={onOpenTerminal}
          onOpenNodes={onOpenNodes}
          onRefresh={onRefresh}
          onQuickCapture={setCapturePrefill}
          onResolveApproval={onResolveApproval}
          onAnswerDecision={onAnswerDecision}
          onDismissDecision={onDismissDecision}
          onCancelTakeover={onCancelTakeover}
          onReviewDraft={onReviewDraft}
          onReplyTerminalAttention={onReplyTerminalAttention}
          onDismissTerminalAttention={onDismissTerminalAttention}
        />
      </aside>
      <QuickKnowledgeCaptureModal
        open={Boolean(capturePrefill)}
        hubUrl={hubUrl}
        prefill={capturePrefill}
        bots={bots}
        onClose={() => setCapturePrefill(null)}
        onSaved={onRefresh}
      />
    </>
  );
}

export const NeedsYouDrawer = memo(NeedsYouDrawerInner);
