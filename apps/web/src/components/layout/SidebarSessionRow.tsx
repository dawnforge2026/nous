import {
  Archive,
  Globe,
  HelpCircle,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  SessionAttentionSummary,
  WorkstreamAttentionSummary,
} from "../../hooks/useCockpitSessions.js";
import { getSessionDisplayTitle, type SessionSummary } from "../../lib/api.js";
import type { MainRoute, SidebarSection } from "../../lib/app-routing.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  formatRolloverBadge,
  getSessionDerivedStateMeta,
  resolveEffectiveDerivedState,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import { summarizeSessionPlan } from "../SessionPlanBar.js";

export type SidebarAttentionBadgeInput =
  | SessionAttentionSummary
  | (WorkstreamAttentionSummary & { childTotal?: number });

export function formatSidebarAttentionLabel(
  attention: SidebarAttentionBadgeInput,
  compact = false,
): string {
  if (compact) return String(attention.total);
  if (attention.childTotal && attention.childTotal === attention.total) {
    return `子·${attention.total}`;
  }
  const activeKinds = [
    attention.decisions > 0 ? `${attention.decisions} 决策` : null,
    attention.approvals > 0 ? `${attention.approvals} 审批` : null,
    attention.takeovers > 0 ? `${attention.takeovers} 接管` : null,
    attention.drafts > 0 ? `${attention.drafts} 提案` : null,
    attention.terminals > 0 ? `${attention.terminals} 终端` : null,
  ].filter((x): x is string => Boolean(x));
  if (activeKinds.length === 1) {
    return activeKinds[0]!;
  }
  return `待处理 ${attention.total}`;
}

export function SidebarAttentionBadge({
  attention,
  compact = false,
  testId = "sidebar-attention-badge",
  derivedStateAttr,
}: {
  attention: SidebarAttentionBadgeInput;
  compact?: boolean;
  testId?: string;
  derivedStateAttr?: string;
}) {
  if (!attention || attention.total <= 0) return null;

  const isWarn =
    attention.approvals > 0 || attention.takeovers > 0 || attention.terminals > 0;
  const badgeClass = isWarn ? "ui-badge-warn" : "ui-badge-accent";
  const label = formatSidebarAttentionLabel(attention, compact);
  const icon =
    attention.approvals > 0 ? (
      <ShieldAlert size={10} style={{ flexShrink: 0 }} />
    ) : attention.takeovers > 0 ? (
      <Globe size={10} style={{ flexShrink: 0 }} />
    ) : attention.terminals > 0 ? (
      <Terminal size={10} style={{ flexShrink: 0 }} />
    ) : attention.decisions > 0 ? (
      <HelpCircle size={10} style={{ flexShrink: 0 }} />
    ) : (
      <Sparkles size={10} style={{ flexShrink: 0 }} />
    );

  return (
    <span
      data-testid={testId}
      data-derived-state={derivedStateAttr}
      data-attention-count={attention.total}
      className={`ui-badge ${badgeClass}`}
      style={{
        padding: compact ? "0 4px" : "0 5px",
        fontSize: 10,
        lineHeight: "16px",
        flexShrink: 0,
        whiteSpace: "nowrap",
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
      }}
      title={attention.breakdownText || `待你处理 (${attention.total})`}
    >
      {icon}
      <span>{label}</span>
    </span>
  );
}

export function PlanMiniBadge({ sess }: { sess: SessionSummary }) {
  if (
    sess.status !== "running" &&
    sess.status !== "checkpointing" &&
    sess.status !== "awaiting_approval"
  ) {
    return null;
  }
  const planSummary = summarizeSessionPlan(sess.latestPlan, sess.status);
  if (!planSummary || planSummary.allCompleted) return null;
  return (
    <span
      className="ui-badge ui-badge-accent mono"
      style={{
        padding: "0 4px",
        fontSize: 10,
        flexShrink: 0,
        fontVariantNumeric: "tabular-nums",
      }}
      title={
        planSummary.currentEntry
          ? `任务进度 ${planSummary.badgeText} · ${planSummary.currentEntry.activeForm || planSummary.currentEntry.content}`
          : `任务进度 ${planSummary.badgeText}`
      }
    >
      {planSummary.badgeText}
    </span>
  );
}

export interface SidebarSessionRowProps {
  chain: FoldedSessionChain<SessionSummary>;
  section: SidebarSection;
  showBotBadge?: boolean;
  indent?: number;
  active: boolean;
  botName?: string;
  /** Optional all-type pending attention summary (direct + delegated child rollup). */
  attention?: SessionAttentionSummary | null;
  isRenaming: boolean;
  renameDraft: string;
  onChangeRenameDraft: (val: string) => void;
  onStartRename: (sess: SessionSummary) => void;
  onCancelRename: () => void;
  onCommitRename: (sess: SessionSummary) => Promise<void>;
  onNavigate: (next: MainRoute, opts?: { sidebarSection?: SidebarSection | null }) => void;
  onTogglePin: (sess: SessionSummary) => Promise<void>;
  onArchive: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
  onDelete: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
}

export function SidebarSessionRow({
  chain,
  section,
  showBotBadge = false,
  indent = 0,
  active,
  botName,
  attention = null,
  isRenaming,
  renameDraft,
  onChangeRenameDraft,
  onStartRename,
  onCancelRename,
  onCommitRename,
  onNavigate,
  onTogglePin,
  onArchive,
  onDelete,
}: SidebarSessionRowProps) {
  const renameIme = useImeCompositionGuard();
  const sess = chain.latest;
  const title = getSessionDisplayTitle(sess, botName);
  const hasLiveAttention = Boolean(attention && attention.total > 0);
  const baseDerivedState = resolveEffectiveDerivedState(sess);
  const derivedState =
    hasLiveAttention && baseDerivedState !== "closed" ? "needs_you" : baseDerivedState;
  const derivedMeta = getSessionDerivedStateMeta(derivedState);
  const showStatusDot = derivedState !== "idle";
  const showDerivedPill = derivedMeta.showPillInSidebar;
  const statusTooltip =
    hasLiveAttention && attention
      ? `${derivedMeta.label} (${attention.breakdownText || attention.total})`
      : derivedState === "waiting_wakeup" && sess.pendingWakeupsCount
        ? `${derivedMeta.label} (${sess.pendingWakeupsCount})`
        : derivedState === "waiting_delegation" && sess.activeDelegationsCount
          ? `${derivedMeta.label} (${sess.activeDelegationsCount})`
          : derivedState === "needs_you" && sess.pendingAttentionCount
            ? `${derivedMeta.label} (${sess.pendingAttentionCount})`
            : derivedMeta.label;

  const rolloverBadge = formatRolloverBadge(chain.rolloverCount);

  return (
    <div
      className="sidebar-session-row"
      data-active={active}
      style={{ paddingLeft: indent }}
    >
      {isRenaming ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renameIme.isRecentlyComposing()) return;
            void onCommitRename(sess);
          }}
          style={{ flex: 1, padding: "2px 4px", display: "flex", gap: 4 }}
        >
          <input
            autoFocus
            className="ui-input"
            style={{ height: 24, padding: "2px 6px", fontSize: 12 }}
            value={renameDraft}
            onChange={(e) => onChangeRenameDraft(e.target.value)}
            onBlur={() => void onCommitRename(sess)}
            {...renameIme.compositionProps}
            onKeyDown={(e) => {
              if (renameIme.blockPostCompositionFormEnter(e)) return;
              if (renameIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                onCancelRename();
              }
            }}
          />
        </form>
      ) : (
        <>
          <button
            type="button"
            onClick={() =>
              onNavigate(
                { kind: "session", sessionId: sess.id },
                { sidebarSection: section },
              )
            }
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              background: "transparent",
              padding: "5px 6px 5px 8px",
              color: active ? "var(--accent-primary)" : "var(--text-secondary)",
              fontWeight: active ? 600 : 450,
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              cursor: "pointer",
              textAlign: "left",
            }}
            title={
              chain.rolloverCount > 0
                ? `${title} · ${statusTooltip} · Gen#${chain.generationIndex} (${rolloverBadge})`
                : `${title} · ${statusTooltip}`
            }
          >
            {sess.pinned ? (
              <Pin size={11} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
            ) : showStatusDot ? (
              <span
                className={`status-dot ${derivedMeta.dotClass}`}
                style={{ flexShrink: 0 }}
                title={statusTooltip}
              />
            ) : (
              <MessageSquare size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
            )}
            {sess.pinned && showStatusDot && derivedState !== "closed" && (
              <span
                className={`status-dot ${derivedMeta.dotClass}`}
                style={{ flexShrink: 0 }}
                title={statusTooltip}
              />
            )}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
              {title}
            </span>
            {hasLiveAttention && attention ? (
              <SidebarAttentionBadge
                attention={attention}
                testId="sidebar-attention-badge"
                derivedStateAttr={derivedState}
              />
            ) : showDerivedPill ? (
              <span
                data-testid="sidebar-derived-state-pill"
                data-derived-state={derivedState}
                className={`ui-badge ${derivedMeta.badgeClass}`}
                style={{
                  padding: "0 5px",
                  fontSize: 10,
                  lineHeight: "16px",
                  flexShrink: 0,
                  whiteSpace: "nowrap",
                }}
                title={statusTooltip}
              >
                {derivedMeta.shortLabel}
              </span>
            ) : null}
            <PlanMiniBadge sess={sess} />
            {chain.rolloverCount > 0 && (
              <span
                className="ui-badge mono"
                style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
              >
                {rolloverBadge}
              </span>
            )}
            {showBotBadge && botName && (
              <span style={{ fontSize: 10.5, color: "var(--text-faint)", flexShrink: 0 }}>
                {botName}
              </span>
            )}
          </button>

          <div className="sidebar-row-actions">
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, width: 20, padding: 0 }}
              title="重命名"
              aria-label="重命名会话"
              onClick={(e) => {
                e.stopPropagation();
                onStartRename(sess);
              }}
            >
              <Pencil size={11} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, width: 20, padding: 0 }}
              title={sess.pinned ? "取消置顶" : "置顶"}
              aria-label={sess.pinned ? "取消置顶" : "置顶会话"}
              onClick={(e) => {
                e.stopPropagation();
                void onTogglePin(sess);
              }}
            >
              {sess.pinned ? <PinOff size={11} /> : <Pin size={11} />}
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, width: 20, padding: 0 }}
              title="归档"
              aria-label="归档会话"
              onClick={(e) => {
                e.stopPropagation();
                void onArchive(sess, chain.allIds);
              }}
            >
              <Archive size={11} />
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, width: 20, padding: 0, color: "var(--status-danger)" }}
              title="删除"
              aria-label="删除会话"
              onClick={(e) => {
                e.stopPropagation();
                void onDelete(sess, chain.allIds);
              }}
            >
              <Trash2 size={11} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
