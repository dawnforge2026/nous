import { useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Archive,
  Columns2,
  ExternalLink,
  EyeOff,
  Globe,
  HelpCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  ShieldAlert,
  Sparkles,
  Swords,
  Tag,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  dispatchOpenSplitSession,
  triggerPopoutRouteWindow,
} from "../../hooks/useCockpitNavigation.js";
import type {
  SessionAttentionSummary,
  WorkstreamAttentionSummary,
} from "../../hooks/useCockpitSessions.js";
import { getSessionDisplayTitle, type SessionRaceLaneRecord, type SessionRaceRecord, type SessionSummary } from "../../lib/api.js";
import {
  formatRaceLaneBadge,
  isRaceBlindHidden,
  stripLegacyRaceTitlePrefix,
} from "../race/race-events.js";
import { routeToHash, type MainRoute, type SidebarSection } from "../../lib/app-routing.js";
import { useHasSessionDraft } from "../../lib/composer-drafts.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  clearSessionLaneUnseen,
  useSessionLaneUnseenStatus,
} from "../../lib/session-read-state.js";
import {
  formatRelativeTime,
  formatRolloverBadge,
  getSessionDerivedStateMeta,
  resolveEffectiveDerivedState,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import { summarizeSessionPlan } from "../../lib/session-plan-summary.js";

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

export function SidebarSidechatRunningBadge({ count }: { count?: number | null }) {
  const activeCount = typeof count === "number" && count > 0 ? Math.trunc(count) : 0;
  if (activeCount <= 0) return null;
  const label = activeCount === 1 ? "旁聊运行中" : `旁聊 ×${activeCount}`;
  const tooltip =
    activeCount === 1
      ? "有 1 个旁聊正在后台运行"
      : `有 ${activeCount} 个旁聊正在后台运行`;
  return (
    <span
      data-testid="sidebar-sidechat-running-badge"
      data-active-sidechats-count={activeCount}
      className="ui-badge ui-badge-accent"
      style={{
        padding: "0 5px",
        fontSize: 10,
        lineHeight: "16px",
        flexShrink: 0,
        whiteSpace: "nowrap",
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
      }}
      title={tooltip}
    >
      <span
        className="status-dot running"
        style={{ width: 5, height: 5, flexShrink: 0 }}
        aria-hidden="true"
      />
      <span>{label}</span>
    </span>
  );
}

export function PlanMiniBadge({ sess }: { sess: SessionSummary }) {
  const derivedState = resolveEffectiveDerivedState(sess);
  const isWaitingDelegation = derivedState === "waiting_delegation";
  if (
    sess.status !== "running" &&
    sess.status !== "checkpointing" &&
    sess.status !== "awaiting_approval" &&
    !isWaitingDelegation
  ) {
    return null;
  }
  const planSummary = summarizeSessionPlan(sess.latestPlan, sess.status);
  if (!planSummary || planSummary.allCompleted) return null;
  return (
    <span
      data-testid="sidebar-plan-mini-badge"
      className={`ui-badge ${isWaitingDelegation ? "ui-badge-delegation" : "ui-badge-accent"} mono`}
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
  /** Currently active primary session ID when viewing a session route (used for split self-guard). */
  activePrimarySessionId?: string | null;
  /** True when the primary cockpit route is currently a session view. */
  isSessionRoute?: boolean;
  botName?: string;
  /** Optional race metadata for race lane rows (provides clean icon, distinct lane badge, and Blind Mode masking). */
  raceInfo?: { race: SessionRaceRecord; lane: SessionRaceLaneRecord } | null;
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
  bulkMode?: boolean;
  bulkSelected?: boolean;
  onToggleBulkSelect?: (sessionId: string) => void;
  onEditTags?: (sess: SessionSummary) => void;
}

/**
 * Pure single-shot rename guard helper: prevents Enter+Blur double commits,
 * Escape+Blur phantom commits, and CJK IME composition blur commits.
 */
export function shouldCommitRenameOnBlur(
  alreadyFinalized: boolean,
  isRecentlyComposing: boolean,
): boolean {
  return !alreadyFinalized && !isRecentlyComposing;
}

export function SidebarSessionRow({
  chain,
  section,
  showBotBadge = false,
  indent = 0,
  active,
  activePrimarySessionId = null,
  isSessionRoute = false,
  botName,
  raceInfo = null,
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
  bulkMode = false,
  bulkSelected = false,
  onToggleBulkSelect,
  onEditTags,
}: SidebarSessionRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const renameIme = useImeCompositionGuard();
  const renameDoneRef = useRef(false);
  const prevIsRenamingRef = useRef(isRenaming);
  if (prevIsRenamingRef.current !== isRenaming) {
    prevIsRenamingRef.current = isRenaming;
    if (isRenaming) {
      renameDoneRef.current = false;
    }
  }
  const hasDraft = useHasSessionDraft(chain.allIds);
  const laneAliases = [chain.logicalLaneId, ...chain.allIds];
  const unseenStatus = useSessionLaneUnseenStatus(laneAliases);
  const sess = chain.latest;
  const isRaceSession = Boolean(sess.raceId || raceInfo);
  const blindHidden = Boolean(raceInfo && isRaceBlindHidden(raceInfo.race));
  const rawTitle = getSessionDisplayTitle(sess, botName);
  const title = raceInfo
    ? stripLegacyRaceTitlePrefix(raceInfo.race.title) || "多路赛马"
    : isRaceSession
      ? stripLegacyRaceTitlePrefix(rawTitle) || "多路赛马"
      : rawTitle;
  const raceLaneBadge = raceInfo
    ? formatRaceLaneBadge(raceInfo.race, raceInfo.lane, { includeBotName: false })
    : isRaceSession
      ? sess.raceLaneId
        ? `赛道 ${sess.raceLaneId.replace(/^lane_/, "#")}`
        : null
      : null;
  const hasLiveAttention = Boolean(attention && attention.total > 0);
  const baseDerivedState = resolveEffectiveDerivedState(sess);
  const derivedState =
    hasLiveAttention && baseDerivedState !== "closed" ? "needs_you" : baseDerivedState;
  const derivedMeta = getSessionDerivedStateMeta(derivedState);
  const activeSidechatsCount =
    typeof sess.activeSidechatsCount === "number" && sess.activeSidechatsCount > 0
      ? Math.trunc(sess.activeSidechatsCount)
      : 0;
  const showSidechatIdleRunningDot = derivedState === "idle" && activeSidechatsCount > 0;
  const showCompletedUnread =
    derivedState === "idle" && !active && unseenStatus === "completed";
  const showErrorUnread =
    !active && unseenStatus === "error" && derivedState !== "closed";
  const showStatusDot =
    derivedState !== "idle" ||
    showSidechatIdleRunningDot ||
    showCompletedUnread ||
    showErrorUnread;
  const effectiveDotClass = showSidechatIdleRunningDot
    ? "running"
    : showCompletedUnread
      ? "online"
      : showErrorUnread && derivedState === "idle"
        ? "danger"
        : derivedMeta.dotClass;
  const showDerivedPill = derivedMeta.showPillInSidebar;
  const delegationTargetsText =
    sess.activeDelegationTargets && sess.activeDelegationTargets.length > 0
      ? `（${sess.activeDelegationTargets.slice(0, 2).join("、")}${sess.activeDelegationTargets.length > 2 ? "…" : ""}）`
      : "";
  const statusTooltip =
    hasLiveAttention && attention
      ? `${derivedMeta.label} (${attention.breakdownText || attention.total})`
      : derivedState === "waiting_wakeup" && sess.pendingWakeupsCount
        ? `${derivedMeta.label} (${sess.pendingWakeupsCount})`
        : derivedState === "waiting_delegation"
          ? sess.activeDelegationsCount
            ? `协作进行中 · 等待 ${sess.activeDelegationsCount} 项委派回报${delegationTargetsText}`
            : "协作进行中"
          : derivedState === "needs_you" && sess.pendingAttentionCount
            ? `${derivedMeta.label} (${sess.pendingAttentionCount})`
            : showSidechatIdleRunningDot
              ? activeSidechatsCount === 1
                ? "有 1 个旁聊正在后台运行"
                : `有 ${activeSidechatsCount} 个旁聊正在后台运行`
              : showCompletedUnread
                ? "任务已完成（未查看）"
                : showErrorUnread
                  ? "任务执行异常（未查看）"
                  : derivedMeta.label;

  const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
  const relativeTime = formatRelativeTime(sess.updatedAt);

  const metaLeftParts: string[] = [];
  if (showBotBadge && botName) metaLeftParts.push(botName);
  if (sess.stageTag) metaLeftParts.push(sess.stageTag);
  metaLeftParts.push(relativeTime);
  const metaLeftText = metaLeftParts.join(" · ");

  const isSameAsPrimary = Boolean(
    activePrimarySessionId &&
      (sess.id === activePrimarySessionId || chain.allIds.includes(activePrimarySessionId)),
  );

  const handleOpenInSplit = () => {
    if (isSameAsPrimary) return;
    if (isSessionRoute && activePrimarySessionId) {
      dispatchOpenSplitSession(sess.id);
    } else {
      onNavigate({ kind: "session", sessionId: sess.id }, { sidebarSection: section });
    }
  };

  const handleOpenInNewWindow = () => {
    void triggerPopoutRouteWindow(routeToHash({ kind: "session", sessionId: sess.id }), title);
  };

  return (
    <div
      className="sidebar-session-row"
      data-active={active}
      data-session-id={sess.id}
      data-menu-open={menuOpen ? "true" : undefined}
      data-testid="sidebar-session-row"
      style={{ paddingLeft: indent }}
      onContextMenu={(e) => {
        if (isRenaming) return;
        e.preventDefault();
        setMenuOpen(true);
      }}
    >
      {isRenaming ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renameDoneRef.current || renameIme.isRecentlyComposing()) return;
            renameDoneRef.current = true;
            void onCommitRename(sess);
          }}
          style={{ flex: 1, padding: "4px 6px", display: "flex", gap: 4 }}
        >
          <input
            autoFocus
            data-testid="sidebar-rename-input"
            className="ui-input"
            style={{ height: 26, padding: "2px 7px", fontSize: 12.5 }}
            value={renameDraft}
            onChange={(e) => onChangeRenameDraft(e.target.value)}
            onBlur={() => {
              if (!shouldCommitRenameOnBlur(renameDoneRef.current, renameIme.isRecentlyComposing())) {
                return;
              }
              renameDoneRef.current = true;
              void onCommitRename(sess);
            }}
            {...renameIme.compositionProps}
            onKeyDown={(e) => {
              if (renameIme.blockPostCompositionFormEnter(e)) return;
              if (renameIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                if (renameDoneRef.current) return;
                renameDoneRef.current = true;
                onCancelRename();
              }
            }}
          />
        </form>
      ) : (
        <>
          {bulkMode && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                paddingLeft: 8,
                cursor: "pointer",
                flexShrink: 0,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                data-testid="sidebar-session-checkbox"
                data-session-id={sess.id}
                checked={bulkSelected}
                aria-label={`选择会话 ${title}`}
                onChange={() => onToggleBulkSelect?.(sess.id)}
                style={{ cursor: "pointer", accentColor: "var(--accent-primary)" }}
              />
            </label>
          )}
          <button
            type="button"
            onClick={(e) => {
              if (bulkMode) {
                e.preventDefault();
                onToggleBulkSelect?.(sess.id);
                return;
              }
              const wantsSplit = e.metaKey || e.ctrlKey || e.altKey;
              if (wantsSplit && isSessionRoute && activePrimarySessionId) {
                e.preventDefault();
                if (!isSameAsPrimary) {
                  clearSessionLaneUnseen(laneAliases);
                  dispatchOpenSplitSession(sess.id);
                }
                return;
              }
              clearSessionLaneUnseen(laneAliases);
              onNavigate(
                { kind: "session", sessionId: sess.id },
                { sidebarSection: section },
              );
            }}
            style={{
              flex: 1,
              minWidth: 0,
              width: "100%",
              border: "none",
              background: "transparent",
              padding: "6px 9px",
              color: active ? "var(--text-primary)" : "var(--text-secondary)",
              display: "flex",
              flexDirection: "column",
              alignItems: "stretch",
              gap: 3,
              cursor: "pointer",
              textAlign: "left",
            }}
            title={
              chain.rolloverCount > 0
                ? `${title} · ${statusTooltip} · Gen#${chain.generationIndex} (${rolloverBadge})`
                : `${title} · ${statusTooltip}`
            }
          >
            {/* Line 1: 100% width dedicated strictly to 6px status indicator + full readable title */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                minWidth: 0,
                width: "100%",
              }}
            >
              {sess.pinned ? (
                <Pin
                  size={11}
                  style={{ flexShrink: 0, color: "var(--accent-primary)" }}
                  aria-label="已置顶"
                />
              ) : (
                <span
                  className={`status-dot ${showStatusDot ? effectiveDotClass : "offline"}`}
                  style={{
                    width: 6,
                    height: 6,
                    flexShrink: 0,
                    opacity: showStatusDot ? 1 : 0.45,
                  }}
                  title={statusTooltip}
                />
              )}
              {isRaceSession && (
                <span
                  data-testid="sidebar-race-icon-badge"
                  title={blindHidden ? "多路赛马（盲测中）" : "多路赛马"}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    background: "color-mix(in srgb, var(--accent-primary) 12%, transparent)",
                    color: "var(--accent-primary)",
                    flexShrink: 0,
                  }}
                >
                  <Swords size={10} />
                </span>
              )}
              <span
                data-testid="sidebar-session-row-title"
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  fontSize: "var(--font-size-base)",
                  fontWeight: active ? 600 : 480,
                  lineHeight: 1.35,
                  color: active ? "var(--text-primary)" : "var(--text-primary)",
                }}
              >
                {title}
              </span>
            </div>

            {/* Dedicated Race Lane Identity Badge (never truncated behind long titles) */}
            {raceLaneBadge && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                  paddingLeft: 13,
                  minWidth: 0,
                }}
              >
                <span
                  data-testid="sidebar-race-lane-badge"
                  data-blind-hidden={blindHidden ? "true" : "false"}
                  className="ui-badge mono"
                  style={{
                    padding: "0 5px",
                    fontSize: 10,
                    lineHeight: "16px",
                    maxWidth: "100%",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    background: blindHidden
                      ? "color-mix(in srgb, var(--status-warn) 12%, var(--bg-subtle))"
                      : "color-mix(in srgb, var(--accent-primary) 9%, var(--bg-subtle))",
                    color: blindHidden ? "var(--status-warn)" : "var(--accent-primary)",
                    borderColor: "transparent",
                  }}
                >
                  {blindHidden && <EyeOff size={9} style={{ flexShrink: 0 }} />}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {raceLaneBadge}
                  </span>
                </span>
              </div>
            )}

            {/* Line 2: Muted metadata on left + compact status/plan/rollover micro-chips on right */}
            {Array.isArray(sess.tags) && sess.tags.length > 0 && (
              <div
                data-testid="sidebar-session-tags-row"
                style={{
                  display: "flex",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 4,
                  paddingLeft: 13,
                  minWidth: 0,
                }}
              >
                {sess.tags.slice(0, 3).map((tag) => (
                  <span
                    key={tag}
                    data-testid="sidebar-session-tag-badge"
                    data-tag={tag}
                    className="ui-badge"
                    style={{
                      padding: "0 5px",
                      fontSize: 10,
                      lineHeight: "15px",
                      color: "var(--accent-primary)",
                      background: "color-mix(in srgb, var(--accent-primary) 9%, var(--bg-subtle))",
                      borderColor: "transparent",
                    }}
                  >
                    #{tag}
                  </span>
                ))}
                {sess.tags.length > 3 && (
                  <span style={{ fontSize: 10, color: "var(--text-faint)" }}>
                    +{sess.tags.length - 3}
                  </span>
                )}
              </div>
            )}

            <div
              data-testid="sidebar-session-row-meta"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                paddingLeft: 13,
                minWidth: 0,
                minHeight: 16,
              }}
            >
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  fontSize: "var(--font-size-xs)",
                  color: "var(--text-muted)",
                  lineHeight: 1.3,
                }}
              >
                {metaLeftText}
              </span>

              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  flexShrink: 0,
                }}
              >
                {!active && hasDraft && (
                  <span
                    data-testid="sidebar-draft-badge"
                    className="ui-badge"
                    style={{
                      padding: "0 5px",
                      fontSize: 10,
                      lineHeight: "16px",
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                      color: "var(--status-warn)",
                      borderColor: "color-mix(in srgb, var(--status-warn) 38%, var(--border-hairline))",
                      background: "color-mix(in srgb, var(--status-warn) 10%, transparent)",
                    }}
                    title="该会话存在未发送的草稿"
                  >
                    草稿
                  </span>
                )}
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
                ) : showCompletedUnread ? (
                  <span
                    data-testid="sidebar-completed-unread-badge"
                    className="ui-badge ui-badge-ok"
                    style={{
                      padding: "0 5px",
                      fontSize: 10,
                      lineHeight: "16px",
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                    }}
                    title="后台任务已完成（点击查看结果）"
                  >
                    已完成
                  </span>
                ) : showErrorUnread ? (
                  <span
                    data-testid="sidebar-error-unread-badge"
                    className="ui-badge ui-badge-danger"
                    style={{
                      padding: "0 5px",
                      fontSize: 10,
                      lineHeight: "16px",
                      flexShrink: 0,
                      whiteSpace: "nowrap",
                    }}
                    title="后台任务执行异常（点击查看）"
                  >
                    异常
                  </span>
                ) : null}
                <SidebarSidechatRunningBadge count={activeSidechatsCount} />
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
              </span>
            </div>
          </button>

          {/* Single hover/focus-within 24x24px '...' Radix action menu (also opened via right-click) */}
          <div className="sidebar-row-menu-float">
            <DropdownMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  data-testid="sidebar-row-menu-trigger"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ width: 24, height: 24, padding: 0, borderRadius: "var(--radius-sm)" }}
                  title="会话操作"
                  aria-label="会话更多操作"
                  onClick={(e) => e.stopPropagation()}
                >
                  <MoreHorizontal size={13} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="radix-menu"
                  side="bottom"
                  align="end"
                  sideOffset={4}
                  onClick={(e) => e.stopPropagation()}
                >
                  <DropdownMenu.Item
                    data-testid="sidebar-row-open-split"
                    className="radix-menu-item"
                    disabled={isSameAsPrimary}
                    onSelect={handleOpenInSplit}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Columns2 size={13} />
                      <span>在右侧分屏打开</span>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    data-testid="sidebar-row-open-window"
                    className="radix-menu-item"
                    onSelect={handleOpenInNewWindow}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <ExternalLink size={13} />
                      <span>在新窗口中打开</span>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator
                    style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                  />
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => void onTogglePin(sess)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      {sess.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                      <span>{sess.pinned ? "取消置顶" : "置顶会话"}</span>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onStartRename(sess)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Pencil size={13} />
                      <span>重命名</span>
                    </span>
                  </DropdownMenu.Item>
                  {onEditTags && (
                    <DropdownMenu.Item
                      data-testid="sidebar-row-edit-tags"
                      className="radix-menu-item"
                      onSelect={() => onEditTags(sess)}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <Tag size={13} />
                        <span>编辑标签</span>
                      </span>
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => void onArchive(sess, chain.allIds)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Archive size={13} />
                      <span>归档会话</span>
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator
                    style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                  />
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    style={{ color: "var(--status-danger)" }}
                    onSelect={() => void onDelete(sess, chain.allIds)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Trash2 size={13} />
                      <span>删除会话</span>
                    </span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </>
      )}
    </div>
  );
}
