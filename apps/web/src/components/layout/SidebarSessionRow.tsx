import { Archive, MessageSquare, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { getSessionDisplayTitle, type SessionSummary } from "../../lib/api.js";
import type { MainRoute, SidebarSection } from "../../lib/app-routing.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  formatRolloverBadge,
  getSessionStatusMeta,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import { summarizeSessionPlan } from "../SessionPlanBar.js";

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
  const statusMeta = getSessionStatusMeta(sess.status);
  const showStatusDot =
    sess.status === "running" ||
    sess.status === "awaiting_approval" ||
    sess.status === "checkpointing" ||
    sess.status === "paused" ||
    sess.status === "interrupted_unknown" ||
    sess.status === "closed";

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
                ? `${title} · ${statusMeta.label} · Gen#${chain.generationIndex} (${rolloverBadge})`
                : `${title} · ${statusMeta.label}`
            }
          >
            {sess.pinned ? (
              <Pin size={11} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
            ) : showStatusDot ? (
              <span
                className={`status-dot ${statusMeta.dotClass}`}
                style={{ flexShrink: 0 }}
                title={statusMeta.label}
              />
            ) : (
              <MessageSquare size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
            )}
            {sess.pinned && showStatusDot && sess.status !== "closed" && (
              <span
                className={`status-dot ${statusMeta.dotClass}`}
                style={{ flexShrink: 0 }}
                title={statusMeta.label}
              />
            )}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
              {title}
            </span>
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
