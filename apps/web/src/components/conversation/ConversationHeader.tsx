import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { ConversationTurn } from "../../lib/chat-stream.js";
import { ConversationOutlinePopover } from "./ConversationOutlinePopover.js";
import { ConversationHeaderGitPill } from "./ConversationHeaderGitPill.js";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowUpLeft,
  Bell,
  BellOff,
  BookOpen,
  Check,
  Clock,
  Columns2,
  Download,
  ExternalLink,
  EyeOff,
  FileText,
  GitBranch,
  GitCompare,
  GitFork,
  History,
  Info,
  Layers,
  MessagesSquare,
  MoreHorizontal,
  Package,
  PanelRight,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Swords,
  X,
} from "lucide-react";
import { useSplitPaneControls } from "../layout/SplitPaneContext.js";
import { triggerPopoutRouteWindow } from "../../hooks/useCockpitNavigation.js";
import {
  formatNodeDisplay,
  getSessionDisplayTitle,
  updateSessionApi,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type NodeSummary,
  type ParentWakeupMode,
  type ProjectSummary,
  type SessionContextMode,
  type SessionExportFormat,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { routeToHash } from "../../lib/app-routing.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { inspectorShortcutLabel, macDragRegionProps, sidechatShortcutLabel } from "../../lib/platform.js";
import { canForkSessionAtTurn } from "../../lib/rollback-ux.js";
import { stripLegacyRaceTitlePrefix, type RaceSessionContext } from "../race/race-events.js";
import {
  getSessionDerivedStateMeta,
  resolveEffectiveDerivedState,
  type ContextWaterLevel,
} from "../../lib/rollover-chains.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { InspectorTab } from "../RightInspector.js";
import { ContextWaterLevelPopover } from "../ui/ContextWaterLevelPopover.js";
import { PromoteToRoomPopover } from "../collab/PromoteToRoomPopover.js";
import type { InspectorOpenContext } from "./helpers.js";

const EMPTY_BOOKMARKS: ReadonlySet<number> = new Set<number>();

export interface RolloverChainInfo {
  segments: SessionSummary[];
  currentIdx: number;
  latestSegment: SessionSummary | null;
  isViewingOlderSegment: boolean;
  targetLatestSessionId: string | null;
}

export interface ConversationHeaderProps {
  hubUrl?: string;
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  project: ProjectSummary | null;
  activeStreamSessionId: string;
  topBarLeftInset: number;
  isMacOverlay: boolean;
  inspectorOpen: boolean;
  editingTitle: boolean;
  setEditingTitle: (v: boolean) => void;
  titleDraft: string;
  setTitleDraft: (v: string) => void;
  onSaveTitle: () => Promise<void>;
  refreshingTitle?: boolean;
  onRefreshTitleFromGoal?: () => Promise<void>;
  onQuickUpgradeToWorkstream?: () => Promise<void>;
  linkedWorkstream: WorkstreamSummary | null;
  selectableWorkstreams: WorkstreamSummary[];
  delegationChildCount: number;
  workstreamModalOpen: boolean;
  setWorkstreamModalOpen: (v: boolean) => void;
  wsDraftId: string;
  setWsDraftId: (v: string) => void;
  wsDraftStageTag: string;
  setWsDraftStageTag: (v: string) => void;
  wsDraftContextMode: SessionContextMode;
  setWsDraftContextMode: (v: SessionContextMode) => void;
  wsIncludeSubtree: boolean;
  setWsIncludeSubtree: (v: boolean) => void;
  savingWsLink: boolean;
  onOpenWorkstreamModal: () => void;
  onSaveWorkstreamLink: () => Promise<void>;
  onDetachWorkstream: () => Promise<void>;
  forkModalOpen?: boolean;
  setForkModalOpen?: (v: boolean) => void;
  forkTargetTurn?: number;
  forkTitleDraft?: string;
  setForkTitleDraft?: (v: string) => void;
  forkCloneWorktree?: boolean;
  setForkCloneWorktree?: (v: boolean) => void;
  forkBranchDraft?: string;
  setForkBranchDraft?: (v: string) => void;
  forkIncludeUncommitted?: boolean;
  setForkIncludeUncommitted?: (v: boolean) => void;
  forking?: boolean;
  onOpenForkModal?: (atTurn?: number) => void;
  onConfirmFork?: () => Promise<void>;
  contextWaterLevel: ContextWaterLevel;
  rolloverChainInfo: RolloverChainInfo;
  effectiveRolloverCount: number;
  rolloverBadgeLabel: string | null;
  onOpenBot?: (botId: string, subTab?: BotHubSubTab) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkstream?: (workstreamId: string) => void;
  onPromoteToWorkstream?: (session: SessionSummary) => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  /** Optional direct toggle handler for RightInspector (falls back to open / native toggle event). */
  onToggleInspector?: () => void;
  /** Optional Conversation Turn Outline navigator props (provided by ConversationStage). */
  outlineTurns?: readonly ConversationTurn[];
  outlineRunningTurnIndex?: number | null;
  bookmarkedTurns?: ReadonlySet<number>;
  onToggleTurnBookmark?: (turnIndex: number) => void;
  onJumpToTurn?: (turnIndex: number) => void;
  onJumpToEdge?: (edge: "top" | "bottom") => void;
  paneFocused?: boolean;
  /** Optional 1-click secret-redacted session export handler (Markdown / JSONL / Trace JSON). */
  onExportSession?: (format: SessionExportFormat) => void | Promise<void>;
  /** Optional Race Arena lane context for clean icon/badge rendering and strict Blind Mode masking. */
  raceContext?: RaceSessionContext | null;
  /** When true, render a compact single-row race lane header instead of full 48px duplicate header. */
  compactRacePane?: boolean;
  /** Native `/compact` controls forwarded to ContextWaterLevelPopover. */
  supportsCompact?: boolean;
  compacting?: boolean;
  isRunning?: boolean;
  onTriggerCompact?: () => void | Promise<void>;
  /** Optional handler for toggling parent wakeup mode on delegated child sessions. */
  onUpdateParentWakeupMode?: (mode: ParentWakeupMode) => void | Promise<void>;
}

const PARENT_WAKEUP_MODE_META: Record<
  ParentWakeupMode,
  { label: string; hint: string }
> = {
  delegated_only: {
    label: "仅委托轮次同步父会话",
    hint: "默认 · 你直接追问时不唤醒父会话",
  },
  muted: {
    label: "已断开父会话回传",
    hint: "静默 · 所有轮次均不回传父会话",
  },
  always: {
    label: "每轮同步父会话",
    hint: "每轮完成后均向父会话回报",
  },
};

const PARENT_WAKEUP_MODE_ORDER: readonly ParentWakeupMode[] = [
  "delegated_only",
  "muted",
  "always",
];

export function ConversationHeader({
  hubUrl,
  session,
  bot,
  node,
  project,
  activeStreamSessionId,
  topBarLeftInset,
  isMacOverlay,
  inspectorOpen,
  editingTitle,
  setEditingTitle,
  titleDraft,
  setTitleDraft,
  onSaveTitle,
  refreshingTitle = false,
  onRefreshTitleFromGoal,
  onQuickUpgradeToWorkstream,
  linkedWorkstream,
  selectableWorkstreams,
  delegationChildCount,
  workstreamModalOpen,
  setWorkstreamModalOpen,
  wsDraftId,
  setWsDraftId,
  wsDraftStageTag,
  setWsDraftStageTag,
  wsDraftContextMode,
  setWsDraftContextMode,
  wsIncludeSubtree,
  setWsIncludeSubtree,
  savingWsLink,
  onOpenWorkstreamModal,
  onSaveWorkstreamLink,
  onDetachWorkstream,
  forkModalOpen = false,
  setForkModalOpen,
  forkTargetTurn = session.turnCount,
  forkTitleDraft = "",
  setForkTitleDraft,
  forkCloneWorktree = false,
  setForkCloneWorktree,
  forkBranchDraft = "",
  setForkBranchDraft,
  forkIncludeUncommitted = true,
  setForkIncludeUncommitted,
  forking = false,
  onOpenForkModal,
  onConfirmFork,
  contextWaterLevel,
  rolloverChainInfo,
  effectiveRolloverCount,
  rolloverBadgeLabel,
  onOpenBot,
  onOpenSession,
  onOpenWorkstream,
  onPromoteToWorkstream,
  onOpenInspector,
  onToggleInspector,
  outlineTurns,
  outlineRunningTurnIndex = null,
  bookmarkedTurns,
  onToggleTurnBookmark,
  onJumpToTurn,
  onJumpToEdge,
  paneFocused = true,
  onExportSession,
  raceContext = null,
  compactRacePane = false,
  supportsCompact = false,
  compacting = false,
  isRunning = false,
  onTriggerCompact,
  onUpdateParentWakeupMode,
}: ConversationHeaderProps) {
  const dragProps = useMemo(() => macDragRegionProps(Boolean(isMacOverlay)), [isMacOverlay]);
  const splitControls = useSplitPaneControls();
  const derivedState = useMemo(() => resolveEffectiveDerivedState(session), [session]);
  const derivedStateMeta = useMemo(() => getSessionDerivedStateMeta(derivedState), [derivedState]);
  const titleIme = useImeCompositionGuard();
  const [optimisticWakeupMode, setOptimisticWakeupMode] = useState<ParentWakeupMode | null>(null);
  const [savingWakeupMode, setSavingWakeupMode] = useState(false);

  useEffect(() => {
    setOptimisticWakeupMode(null);
  }, [session.id, session.parentWakeupMode]);

  const isDelegatedChildSession =
    Boolean(session.parentSessionId) &&
    (session.edgeKind === "delegation" ||
      (session.edgeKind === "rollover" && (session.delegationDepth ?? 0) > 0));
  const currentParentWakeupMode: ParentWakeupMode =
    optimisticWakeupMode ?? session.parentWakeupMode ?? "delegated_only";
  const currentWakeupMeta = PARENT_WAKEUP_MODE_META[currentParentWakeupMode];

  const handleSelectParentWakeupMode = async (nextMode: ParentWakeupMode) => {
    if (savingWakeupMode || nextMode === currentParentWakeupMode) return;
    setOptimisticWakeupMode(nextMode);
    setSavingWakeupMode(true);
    try {
      if (onUpdateParentWakeupMode) {
        await onUpdateParentWakeupMode(nextMode);
      } else if (hubUrl) {
        await updateSessionApi(hubUrl, activeStreamSessionId, { parentWakeupMode: nextMode });
      }
    } catch {
      setOptimisticWakeupMode(null);
    } finally {
      setSavingWakeupMode(false);
    }
  };
  const isRaceSession = Boolean(raceContext || session.raceId);
  const blindHidden = Boolean(raceContext?.blindHidden);
  const rawDisplayTitle = getSessionDisplayTitle(session, bot?.name);
  const displayTitle = raceContext
    ? raceContext.cleanTitle
    : isRaceSession
      ? stripLegacyRaceTitlePrefix(rawDisplayTitle) || "多路赛马"
      : rawDisplayTitle;
  const forkSourceSessionId =
    session.forkedFromSessionId ??
    (session.edgeKind === "fork" ? session.parentSessionId ?? null : null);
  const canForkHeader = canForkSessionAtTurn({ session, turnIndex: session.turnCount });

  // Respond to global `nous:open-inspector-tab` shortcut when rendered standalone (AppShell handles it globally first)
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handler = (evt: Event) => {
      if (evt.defaultPrevented) return;
      const detail = (evt as CustomEvent<InspectorTab | { tab?: InspectorTab }>).detail;
      const tab = typeof detail === "string" ? detail : detail?.tab;
      if (!tab || tab === "terminal") return;
      evt.preventDefault();
      onOpenInspector(tab);
    };
    window.addEventListener("nous:open-inspector-tab", handler);
    return () => window.removeEventListener("nous:open-inspector-tab", handler);
  }, [onOpenInspector, session.nodeId]);

  const handleToggleInspectorClick = () => {
    if (onToggleInspector) {
      onToggleInspector();
      return;
    }
    if (inspectorOpen) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("nous:native-action", { detail: { action: "toggle-inspector" } }),
        );
      }
      return;
    }
    onOpenInspector("info");
  };

  const waterLevelLabelText = contextWaterLevel.unknown ? "--" : `${contextWaterLevel.pct}%`;
  const fullNodeLabel = node ? formatNodeDisplay(node) : session.nodeId;
  const compactNodeLabel = node
    ? fullNodeLabel.replace(/\s*·\s*(?:Linux|macOS|Windows|Darwin|Win32)\s*$/i, "").trim() ||
      fullNodeLabel
    : session.nodeId;

  return (
    <>
      {/* Calm Precision 2.0 — Contextual Header (or Slim 36px Race Lane Sub-Header in Arena mode) */}
      <header
        className="nous-topbar nous-chat-topbar-container"
        data-testid={compactRacePane && raceContext ? "race-pane-compact-header" : "conversation-header"}
        data-race-compact={compactRacePane && raceContext ? "true" : "false"}
        {...dragProps}
        style={{
          height: compactRacePane && raceContext ? 36 : "var(--topbar-height, 48px)",
          minHeight: compactRacePane && raceContext ? 36 : "var(--topbar-height, 48px)",
          paddingTop: 0,
          paddingBottom: 0,
          paddingRight: 12,
          paddingLeft: compactRacePane && raceContext ? 12 : Math.max(14, topBarLeftInset),
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        {/* LEFT ZONE: Compact single-row Race Lane Header when in Race Arena, else full header */}
        {compactRacePane && raceContext ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              minWidth: 0,
              flex: 1,
              overflow: "hidden",
            }}
          >
            <span
              className={`status-dot ${derivedStateMeta.dotClass}`}
              style={{ width: 7, height: 7, flexShrink: 0 }}
              title={derivedStateMeta.label}
            />
            <span
              data-testid="race-pane-lane-badge"
              data-blind-hidden={blindHidden ? "true" : "false"}
              className="ui-badge mono"
              style={{
                padding: "1px 7px",
                fontSize: 11.5,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                maxWidth: "100%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                background: blindHidden
                  ? "color-mix(in srgb, var(--status-warn) 14%, var(--bg-subtle))"
                  : "color-mix(in srgb, var(--accent-primary) 10%, var(--bg-subtle))",
                color: blindHidden ? "var(--status-warn)" : "var(--accent-primary)",
                borderColor: "transparent",
              }}
            >
              {blindHidden ? (
                <EyeOff size={11} style={{ flexShrink: 0 }} />
              ) : (
                <Swords size={11} style={{ flexShrink: 0 }} />
              )}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {raceContext.laneBadge}
              </span>
            </span>
            {blindHidden && (
              <span
                style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}
              >
                盲测中
              </span>
            )}
            {!blindHidden && session.branchName && (
              <span
                className="mono"
                title={session.branchName}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  fontSize: 11,
                  color: "var(--text-muted)",
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                <GitBranch size={10} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {session.branchName.split("/").pop()}
                </span>
              </span>
            )}
          </div>
        ) : (
        <div
          {...dragProps}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            minWidth: 0,
            flex: 1,
            height: "100%",
          }}
        >
          {session.parentSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs nous-touch-target"
              onClick={() => onOpenSession(forkSourceSessionId ?? session.parentSessionId!)}
              aria-label={session.edgeKind === "fork" ? "返回分叉源会话" : "返回发起委派的父会话"}
              title={session.edgeKind === "fork" ? "返回分叉源会话" : "返回发起委派的父会话"}
              style={{ flexShrink: 0, whiteSpace: "nowrap", height: 28 }}
            >
              {session.edgeKind === "fork" ? <GitFork size={13} /> : <ArrowLeft size={13} />}
              <span className="nous-chat-topbar-btn-label">
                {session.edgeKind === "fork" ? "源会话" : "父会话"}
              </span>
            </button>
          )}

          {/* Refined Neutral Bot Avatar Button (26x26 Craft 3.0 badge) */}
          {bot && onOpenBot ? (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  data-testid="header-bot-avatar"
                  className="nous-header-bot-avatar"
                  title={`跳转到 ${bot.name} 管理页`}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 7,
                    cursor: "pointer",
                  }}
                >
                  {bot.name.slice(0, 1).toUpperCase()}
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="radix-menu" side="bottom" align="start" sideOffset={6}>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "chats")}
                  >
                    <span>打开 {bot.name} 主页</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "knowledge")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <BookOpen size={12} /> 编辑知识与技能
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "cron")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Clock size={12} /> 定时任务
                    </span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className="radix-menu-item"
                    onSelect={() => onOpenBot(bot.id, "settings")}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Settings size={12} /> Bot 配置
                    </span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : (
            <div
              data-testid="header-bot-avatar"
              className="nous-header-bot-avatar"
              style={{
                width: 26,
                height: 26,
                borderRadius: 7,
              }}
            >
              {(bot?.name ?? "B").slice(0, 1).toUpperCase()}
            </div>
          )}

          {/* Title + Single Muted Subtitle Column */}
          <div
            {...dragProps}
            style={{
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              gap: 1,
              minWidth: 140,
              flex: "1 1 140px",
              overflow: "hidden",
              maxHeight: "100%",
            }}
          >
            {/* Row 1: Generous unobstructed Title + hover pencil + compact AI title refresh + active state */}
            <div
              className="nous-chat-topbar-title-row"
              {...dragProps}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                minWidth: 0,
                height: 22,
                lineHeight: 1.2,
                overflow: "hidden",
              }}
            >
              {editingTitle ? (
                <input
                  className="ui-input"
                  style={{ height: 22, fontSize: 13, fontWeight: 600, maxWidth: 320, padding: "1px 8px" }}
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void onSaveTitle()}
                  {...titleIme.compositionProps}
                  onKeyDown={(e) => {
                    if (titleIme.isImeEnterOrComposing(e)) return;
                    if (e.key === "Enter") void onSaveTitle();
                    if (e.key === "Escape") {
                      setTitleDraft(session.title ?? "");
                      setEditingTitle(false);
                    }
                  }}
                  autoFocus
                />
              ) : (
                <button
                  type="button"
                  className="nous-chat-topbar-title"
                  onClick={() => setEditingTitle(true)}
                  title={`${displayTitle}（点击重命名会话）`}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    flex: "0 1 auto",
                    minWidth: 72,
                    maxWidth: "100%",
                    overflow: "hidden",
                    whiteSpace: "nowrap",
                    color: "var(--text-primary)",
                    fontSize: 13.5,
                    fontWeight: 600,
                    lineHeight: 1.25,
                    textAlign: "left",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, overflow: "hidden", minWidth: 0 }}>
                    {isRaceSession && (
                      <Swords size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                    )}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                      {displayTitle}
                    </span>
                    {raceContext && (
                      <span
                        data-testid="header-race-lane-badge"
                        className="ui-badge mono"
                        style={{ fontSize: 10, padding: "0 5px", flexShrink: 0 }}
                      >
                        {raceContext.laneBadge}
                      </span>
                    )}
                  </span>
                  <Pencil
                    size={11}
                    color="var(--text-faint)"
                    className="nous-chat-topbar-title-pencil"
                    style={{ flexShrink: 0 }}
                  />
                </button>
              )}

              {!editingTitle && onRefreshTitleFromGoal && (
                <button
                  type="button"
                  data-testid="refresh-title-from-goal-btn"
                  data-refreshing={refreshingTitle ? "true" : undefined}
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-chat-topbar-meta nous-chat-topbar-refresh-btn"
                  disabled={refreshingTitle}
                  onClick={() => void onRefreshTitleFromGoal()}
                  aria-label={refreshingTitle ? "正在按目标更新标题" : "按目标更新标题"}
                  title={
                    refreshingTitle
                      ? "正在按当前目标更新标题..."
                      : "按当前目标更新标题（基于当前计划、续接摘要或需求目标，零模型开销）"
                  }
                  style={{
                    width: 22,
                    height: 22,
                    lineHeight: 1,
                    padding: 0,
                    flexShrink: 0,
                    whiteSpace: "nowrap",
                    color: "var(--text-muted)",
                  }}
                >
                  <Sparkles
                    size={12}
                    className={refreshingTitle ? "nous-spin" : undefined}
                    style={{ flexShrink: 0 }}
                  />
                </button>
              )}

              {/* Split-pane badge cleanly integrated inside 48px ConversationHeader (0px misalignment) */}
              {splitControls && (
                <span
                  className="nous-split-pane-pill"
                  data-testid="split-pane-header-badge"
                  title="右侧分屏对比会话"
                >
                  <Columns2 size={10.5} style={{ flexShrink: 0 }} />
                  <span>分屏</span>
                </span>
              )}

              {/* Calm hairline-tinted status micro-badge only when non-idle */}
              {derivedState !== "idle" && (
                <button
                  type="button"
                  data-testid="header-derived-state-pill"
                  data-derived-state={derivedState}
                  className={`ui-badge ${derivedStateMeta.badgeClass} nous-header-status-pill`}
                  style={{
                    cursor:
                      derivedState === "waiting_wakeup" || derivedState === "waiting_delegation"
                        ? "pointer"
                        : "default",
                    flexShrink: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  onClick={() => {
                    if (derivedState === "waiting_wakeup") {
                      onOpenInspector("schedule");
                    } else if (derivedState === "waiting_delegation") {
                      onOpenInspector("child");
                    }
                  }}
                  title={
                    derivedState === "waiting_wakeup"
                      ? "点击查看当前会话的定时 / 唤醒任务"
                      : derivedState === "waiting_delegation"
                        ? session.activeDelegationsCount
                          ? `协作进行中 · 等待 ${session.activeDelegationsCount} 项委派回报（点击查看协作面板）`
                          : "协作进行中（点击查看协作面板）"
                        : derivedStateMeta.label
                  }
                >
                  <span className={`status-dot ${derivedStateMeta.dotClass}`} style={{ width: 5.5, height: 5.5 }} />
                  <span>{derivedStateMeta.shortLabel}</span>
                </button>
              )}

              <div {...dragProps} style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />
            </div>

            {/* Row 2: Single muted subtitle line: Bot · Node · Branch · Workstream chip */}
            <div
              className="nous-chat-topbar-meta"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                fontSize: "var(--font-size-xs)",
                lineHeight: 1.25,
                color: "var(--text-muted)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                minWidth: 0,
                flexShrink: 0,
              }}
            >
              {bot && onOpenBot ? (
                <button
                  type="button"
                  onClick={() => onOpenBot(bot.id, "chats")}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    cursor: "pointer",
                    color: "var(--text-secondary)",
                    fontWeight: 500,
                    fontSize: "var(--font-size-xs)",
                    flexShrink: 0,
                  }}
                  title={`进入 ${bot.name} BotHub`}
                >
                  {bot.name}
                </button>
              ) : (
                <span style={{ flexShrink: 0 }}>{bot?.name ?? session.botId}</span>
              )}
              <span style={{ flexShrink: 0, opacity: 0.6 }}>·</span>
              <span
                data-testid="header-node-label"
                title={fullNodeLabel}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  minWidth: 0,
                  overflow: "hidden",
                  flexShrink: 1,
                }}
              >
                <span
                  className={`status-dot ${node?.status === "online" ? "online" : "offline"}`}
                  style={{ width: 6, height: 6, flexShrink: 0 }}
                />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {compactNodeLabel}
                </span>
              </span>

              {!blindHidden && (session.worktreePath || project?.repoPath || session.branchName) && (
                <>
                  <span style={{ flexShrink: 0, opacity: 0.6 }}>·</span>
                  <ConversationHeaderGitPill
                    hubUrl={hubUrl}
                    nodeId={session.nodeId}
                    nodeOnline={node ? node.status === "online" : undefined}
                    worktreePath={session.worktreePath ?? project?.repoPath ?? null}
                    fallbackBranchName={session.branchName}
                    sessionId={session.id}
                    turnCount={session.turnCount}
                    onOpenDiff={() => onOpenInspector("diff")}
                  />
                </>
              )}

              {session.workstreamId && (
                <>
                  <span style={{ flexShrink: 0, opacity: 0.6 }}>·</span>
                  <button
                    type="button"
                    data-testid="header-workstream-chip"
                    style={{
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      cursor: onOpenWorkstream ? "pointer" : "default",
                      color: "var(--accent-primary)",
                      fontSize: "var(--font-size-xs)",
                      fontWeight: 500,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      minWidth: 0,
                      maxWidth: 160,
                      overflow: "hidden",
                      flexShrink: 2,
                    }}
                    title={`所属需求：${linkedWorkstream?.title ?? session.workstreamId}${session.stageTag ? ` · 阶段：${session.stageTag}` : ""}（点击打开需求视图）`}
                    onClick={() => onOpenWorkstream?.(session.workstreamId!)}
                  >
                    <Layers size={10} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {linkedWorkstream?.title ?? session.workstreamId}
                      {session.stageTag ? ` · ${session.stageTag}` : ""}
                    </span>
                  </button>
                </>
              )}

              {forkSourceSessionId && (
                <>
                  <span style={{ flexShrink: 0, opacity: 0.6 }}>·</span>
                  <button
                    type="button"
                    data-testid="fork-lineage-badge"
                    className="mono"
                    style={{
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      fontSize: 10.5,
                      color: "var(--text-muted)",
                      cursor: onOpenSession ? "pointer" : "default",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      flexShrink: 2,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                    title={`Forked from ${forkSourceSessionId} @ Turn ${session.forkedAtTurn ?? 0}（点击跳转源会话）`}
                    onClick={() => onOpenSession?.(forkSourceSessionId)}
                  >
                    <GitFork size={10} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      Fork @ T{session.forkedAtTurn ?? 0}
                    </span>
                  </button>
                </>
              )}

              {isDelegatedChildSession && (
                <>
                  <span style={{ flexShrink: 0, opacity: 0.6 }}>·</span>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        data-testid="parent-wakeup-mode-pill"
                        data-parent-wakeup-mode={currentParentWakeupMode}
                        disabled={savingWakeupMode}
                        title={`${currentWakeupMeta.label}（${currentWakeupMeta.hint} · 点击切换）`}
                        style={{
                          border: "1px solid var(--border-hairline)",
                          background:
                            currentParentWakeupMode === "muted"
                              ? "color-mix(in srgb, var(--bg-subtle) 85%, transparent)"
                              : currentParentWakeupMode === "always"
                                ? "color-mix(in srgb, var(--accent-primary) 10%, var(--bg-subtle))"
                                : "transparent",
                          color:
                            currentParentWakeupMode === "always"
                              ? "var(--accent-primary)"
                              : "var(--text-muted)",
                          borderRadius: 999,
                          padding: "0 6px",
                          height: 18,
                          fontSize: 10.5,
                          fontWeight: 500,
                          lineHeight: 1,
                          cursor: savingWakeupMode ? "wait" : "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          flexShrink: 1,
                          minWidth: 0,
                          maxWidth: 180,
                          overflow: "hidden",
                        }}
                      >
                        {currentParentWakeupMode === "muted" ? (
                          <BellOff size={9.5} style={{ flexShrink: 0 }} />
                        ) : currentParentWakeupMode === "always" ? (
                          <Bell size={9.5} style={{ flexShrink: 0 }} />
                        ) : (
                          <ArrowUpLeft size={9.5} style={{ flexShrink: 0 }} />
                        )}
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {currentWakeupMeta.label}
                        </span>
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content className="radix-menu" side="bottom" align="start" sideOffset={6}>
                        {PARENT_WAKEUP_MODE_ORDER.map((mode) => {
                          const meta = PARENT_WAKEUP_MODE_META[mode];
                          const active = mode === currentParentWakeupMode;
                          return (
                            <DropdownMenu.Item
                              key={mode}
                              data-testid={`parent-wakeup-option-${mode}`}
                              className="radix-menu-item"
                              onSelect={() => void handleSelectParentWakeupMode(mode)}
                              style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}
                            >
                              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                                <span style={{ fontWeight: active ? 600 : 500 }}>{meta.label}</span>
                                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{meta.hint}</span>
                              </div>
                              {active && <Check size={12} style={{ marginTop: 2, flexShrink: 0 }} />}
                            </DropdownMenu.Item>
                          );
                        })}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </>
              )}
            </div>
          </div>
        </div>
        )}

        {/* RIGHT ZONE: Unified Quiet-Ghost Telemetry (Outline + Context) | Divider | Panel Toggles */}
        <div
          data-testid="conversation-header-actions"
          style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}
        >
          {outlineTurns && onJumpToTurn && onToggleTurnBookmark && (
            <ConversationOutlinePopover
              turns={outlineTurns}
              bookmarkedTurns={bookmarkedTurns ?? EMPTY_BOOKMARKS}
              runningTurnIndex={outlineRunningTurnIndex}
              paneFocused={paneFocused}
              onJumpToTurn={onJumpToTurn}
              onJumpToEdge={onJumpToEdge}
              onToggleBookmark={onToggleTurnBookmark}
            />
          )}

          {/* 1. Quiet-Ghost Context Water-Level Ring + Token/Rollover Popover */}
          <ContextWaterLevelPopover
            contextWaterLevel={contextWaterLevel}
            labelText={waterLevelLabelText}
            unknownTooltip="历史会话暂无单步峰值记录"
            waterLevelBar={
              <div
                className="nous-water-level-bar"
                style={{ width: "100%", height: 5 }}
                role="progressbar"
                aria-label="上下文窗口水位"
                aria-valuenow={contextWaterLevel.unknown ? undefined : contextWaterLevel.pct}
                aria-valuetext={
                  contextWaterLevel.unknown
                    ? "历史会话暂无单步峰值记录"
                    : `${contextWaterLevel.pct}%`
                }
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`nous-water-level-fill ${contextWaterLevel.level}`}
                  data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
                  style={{
                    width: contextWaterLevel.unknown
                      ? "0%"
                      : `${Math.max(contextWaterLevel.peak > 0 ? 4 : 0, Math.min(100, contextWaterLevel.pct))}%`,
                  }}
                />
              </div>
            }
            totalInputTokens={session.totalInputTokens ?? 0}
            totalCachedTokens={session.totalCachedTokens ?? 0}
            totalOutputTokens={session.totalOutputTokens ?? 0}
            segments={rolloverChainInfo.segments}
            activeStreamSessionId={activeStreamSessionId}
            effectiveRolloverCount={effectiveRolloverCount}
            rolloverBadgeLabel={rolloverBadgeLabel}
            onOpenSession={onOpenSession}
            supportsCompact={supportsCompact}
            compacting={compacting}
            isRunning={isRunning}
            onTriggerCompact={onTriggerCompact}
          />

          <span
            className="nous-header-actions-divider"
            data-testid="header-actions-divider"
            aria-hidden="true"
          />

          {/* 1a. Quiet-Ghost + Add Member / Promote to CollabRoom Popover (1v1 sessions only) */}
          {hubUrl && session.edgeKind !== "sidechat" && !compactRacePane && (
            <PromoteToRoomPopover
              hubUrl={hubUrl}
              session={session}
              currentBotId={bot?.id}
            />
          )}

          {/* 1b. Quick Side Chat (旁聊) Toggle Button (shown only when Right Inspector is closed to avoid duplicating RightInspectorHeader's SideChat tab) */}
          {session.edgeKind !== "sidechat" && !inspectorOpen && (
            <button
              type="button"
              data-testid="header-sidechat-toggle"
              className="ui-btn ui-btn-ghost ui-btn-sm nous-touch-target"
              aria-label={`旁聊 (${sidechatShortcutLabel()})`}
              title={`旁聊 (${sidechatShortcutLabel()})`}
              onClick={() => {
                const evt = new CustomEvent("nous:open-inspector-tab", {
                  cancelable: true,
                  detail: {
                    tab: "sidechat",
                    toggle: true,
                    ctx: { sessionId: activeStreamSessionId },
                  },
                });
                window.dispatchEvent(evt);
                if (!evt.defaultPrevented) {
                  onOpenInspector("sidechat", { sessionId: activeStreamSessionId });
                }
              }}
              style={{
                height: 28,
                padding: "0 8px",
                borderRadius: 7,
                color: "var(--text-secondary)",
              }}
            >
              <MessagesSquare size={14} />
              <span className="nous-chat-topbar-btn-label">旁聊</span>
            </button>
          )}

          {/* 2. Single Inspector Toggle Button (Craft 3.0 .ui-btn-selected when open; preserves aria-label="查看速览" when closed for E2E compatibility) */}
          <button
            type="button"
            data-testid="header-inspector-toggle-btn"
            data-active={inspectorOpen}
            className={`ui-btn ui-btn-sm ${inspectorOpen ? "ui-btn-selected" : "ui-btn-ghost"} nous-touch-target`}
            aria-label={inspectorOpen ? "收起右侧工作区" : "查看速览"}
            title={`${inspectorOpen ? "收起" : "展开"}右侧工作区 (${inspectorShortcutLabel()})`}
            onClick={handleToggleInspectorClick}
            style={{
              height: 28,
              padding: "0 8px",
              borderRadius: 7,
            }}
          >
            <PanelRight size={14} />
            <span className="nous-chat-topbar-btn-label">工作区</span>
          </button>

          {/* 3. ••• More Actions Overflow Menu (consolidating Fork, Workstream, Terminal, Diff, Segments) */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="chat-topbar-overflow-btn"
                className="nous-icon-btn nous-touch-target"
                aria-label="更多会话操作"
                title="更多操作"
                style={{ borderRadius: 7 }}
              >
                <MoreHorizontal size={15} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="radix-menu" side="bottom" align="end" sideOffset={6}>
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => setEditingTitle(true)}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Pencil size={13} /> 重命名会话
                  </span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  data-testid="header-open-new-window-btn"
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => {
                    void triggerPopoutRouteWindow(
                      routeToHash({ kind: "session", sessionId: session.id }),
                      displayTitle,
                    );
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <ExternalLink size={13} /> 在新窗口中打开
                  </span>
                </DropdownMenu.Item>
                {onRefreshTitleFromGoal && (
                  <DropdownMenu.Item
                    className="radix-menu-item nous-touch-target"
                    onSelect={() => void onRefreshTitleFromGoal()}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Sparkles size={13} /> AI 按目标更新标题
                    </span>
                  </DropdownMenu.Item>
                )}

                <DropdownMenu.Separator
                  style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                />

                {onOpenForkModal && canForkHeader && (
                  <DropdownMenu.Item
                    data-testid="header-fork-session-btn"
                    className="radix-menu-item nous-touch-target"
                    disabled={forking}
                    onSelect={() => requestAnimationFrame(() => onOpenForkModal(session.turnCount))}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <GitFork size={13} /> 无损分叉当前会话
                    </span>
                  </DropdownMenu.Item>
                )}

                <DropdownMenu.Item
                  data-testid="header-workstream-upgrade-btn"
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => {
                    onOpenWorkstreamModal();
                    setWsDraftId(session.workstreamId ?? "");
                    setWsDraftStageTag(session.stageTag ?? "");
                    setWsDraftContextMode(session.contextMode ?? "standard");
                    setWsIncludeSubtree(true);
                    requestAnimationFrame(() => setWorkstreamModalOpen(true));
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Layers size={13} color={session.workstreamId ? "var(--accent-primary)" : undefined} />
                    {session.workstreamId ? "调整所属需求" : "关联 / 升级为需求"}
                  </span>
                </DropdownMenu.Item>

                <DropdownMenu.Separator
                  style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                />

                {(session.worktreePath || project?.repoPath) && (
                  <>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("diff")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <GitCompare size={13} /> 查看代码 Diff
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("files")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                        <FileText size={13} /> 浏览仓库文件
                      </span>
                    </DropdownMenu.Item>
                  </>
                )}

                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("deliverables")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Package size={13} /> 会话产物画布
                  </span>
                </DropdownMenu.Item>

                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("schedule")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Clock size={13} /> 定时 / 唤醒
                    {session.pendingWakeupsCount ? ` (${session.pendingWakeupsCount})` : ""}
                  </span>
                </DropdownMenu.Item>

                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("info")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <Info size={13} /> Bot 知识速览
                  </span>
                </DropdownMenu.Item>

                {onExportSession && (
                  <>
                    <DropdownMenu.Separator
                      style={{ height: 1, background: "var(--border-hairline)", margin: "4px 0" }}
                    />
                    <div
                      data-testid="session-export-menu"
                      style={{ padding: "2px 0" }}
                    >
                      <div
                        style={{
                          padding: "3px 10px 2px",
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: "var(--text-muted)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <Download size={11} /> 导出会话（脱敏）
                      </div>
                      <DropdownMenu.Item
                        data-testid="export-html-report-btn"
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => void onExportSession("html_report")}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          <FileText size={12} /> 交互式 HTML 报告 (.html)
                        </span>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        data-testid="session-export-markdown"
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => void onExportSession("markdown")}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          <FileText size={12} /> Markdown (.md)
                        </span>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        data-testid="session-export-jsonl"
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => void onExportSession("jsonl")}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          <FileText size={12} /> JSONL 审计日志 (.jsonl)
                        </span>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        data-testid="session-export-trace-bundle"
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => void onExportSession("trace_bundle")}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                          <FileText size={12} /> Trace JSON (.json)
                        </span>
                      </DropdownMenu.Item>
                    </div>
                  </>
                )}

                {rolloverChainInfo.segments.length > 1 && onOpenSession && (
                  <>
                    <div
                      style={{
                        borderTop: "1px solid var(--border-hairline)",
                        margin: "4px 0",
                        padding: "5px 8px 2px",
                        fontSize: 10.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      历史前序分段
                    </div>
                    {rolloverChainInfo.segments.map((seg, idx) => (
                      <DropdownMenu.Item
                        key={seg.id}
                        className="radix-menu-item nous-touch-target"
                        onSelect={() => {
                          if (seg.id !== activeStreamSessionId) onOpenSession(seg.id);
                        }}
                      >
                        <span>
                          第 {idx + 1} 段{idx === rolloverChainInfo.segments.length - 1 ? " · 最新" : ""}
                        </span>
                        {seg.id === activeStreamSessionId && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    ))}
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>

          {/* 4. Integrated Split-Pane Controls (swap / promote-to-primary / close) inside 48px ConversationHeader */}
          {splitControls && !compactRacePane && (
            <div
              className="nous-split-header-controls"
              data-testid="split-pane-header-controls"
              aria-label="分屏控制"
            >
              <button
                type="button"
                className="nous-split-pane-action-btn"
                data-testid="split-pane-swap-btn"
                title="交换左右"
                aria-label="交换左右"
                onClick={(e) => {
                  e.stopPropagation();
                  splitControls.onSwapPanes();
                }}
              >
                <ArrowLeftRight size={13} />
              </button>
              <button
                type="button"
                className="nous-split-pane-action-btn"
                data-testid="split-pane-promote-btn"
                title="设为主会话"
                aria-label="设为主会话"
                onClick={(e) => {
                  e.stopPropagation();
                  splitControls.onPromoteToPrimary();
                }}
              >
                <ArrowUpLeft size={13} />
              </button>
              <button
                type="button"
                className="nous-split-pane-action-btn"
                data-testid="split-pane-close-btn"
                title="关闭分屏 (Shift+Esc)"
                aria-label="关闭分屏 (Esc)"
                onClick={(e) => {
                  e.stopPropagation();
                  splitControls.onCloseSplit();
                }}
              >
                <X size={13} />
              </button>
            </div>
          )}

          {/* Controlled Non-Destructive Fork Dialog */}
          {setForkModalOpen && onConfirmFork && (
            <Dialog.Root open={forkModalOpen} onOpenChange={setForkModalOpen}>
              <Dialog.Portal>
                <Dialog.Overlay className="radix-overlay" />
                <Dialog.Content
                  className="radix-content"
                  data-testid="session-fork-dialog"
                  style={{ maxWidth: 440, padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650, display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <GitFork size={15} color="var(--accent-primary)" />
                      <span>从此分叉新会话（Turn {forkTargetTurn}）</span>
                    </Dialog.Title>
                    <Dialog.Close asChild>
                      <button type="button" className="nous-icon-btn" aria-label="关闭">
                        <X size={15} />
                      </button>
                    </Dialog.Close>
                  </div>

                  <Dialog.Description style={{ margin: 0, fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
                    无损创建独立分支会话，保留第 1 至第 {forkTargetTurn} 轮上下文；<strong>原会话记录、检查点与原工作区文件均保持 100% 不变</strong>。
                  </Dialog.Description>

                  <div>
                    <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                      新会话标题（可选）
                    </label>
                    <input
                      className="ui-input"
                      style={{ height: 32, fontSize: 12.5 }}
                      placeholder={`${displayTitle} (Fork @ T${forkTargetTurn})`}
                      value={forkTitleDraft}
                      onChange={(e) => setForkTitleDraft?.(e.target.value)}
                    />
                  </div>

                  {session.worktreePath && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        padding: "10px 12px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={forkCloneWorktree}
                          onChange={(e) => setForkCloneWorktree?.(e.target.checked)}
                        />
                        <span>CoW 克隆独立 Git Worktree（隔离代码改动与构建缓存）</span>
                      </label>
                      {forkCloneWorktree && (
                        <>
                          <div>
                            <label style={{ display: "block", fontSize: 11, color: "var(--text-muted)", marginBottom: 3 }}>
                              新分支名（留空自动生成）
                            </label>
                            <input
                              className="ui-input mono"
                              style={{ height: 30, fontSize: 12 }}
                              placeholder={`fork/t${forkTargetTurn}-experiment`}
                              value={forkBranchDraft}
                              onChange={(e) => setForkBranchDraft?.(e.target.value)}
                            />
                          </div>
                          {forkTargetTurn === session.turnCount && (
                            <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--text-secondary)", cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                checked={forkIncludeUncommitted}
                                onChange={(e) => setForkIncludeUncommitted?.(e.target.checked)}
                              />
                              <span>包含当前工作区未提交的改动（隔离索引快照，不污染原暂存区）</span>
                            </label>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 6, borderTop: "1px solid var(--border-hairline)" }}>
                    <Dialog.Close asChild>
                      <button type="button" className="ui-btn ui-btn-ghost ui-btn-sm" disabled={forking}>
                        取消
                      </button>
                    </Dialog.Close>
                    <button
                      type="button"
                      data-testid="confirm-session-fork-btn"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={forking}
                      onClick={() => void onConfirmFork()}
                    >
                      <GitFork size={13} />
                      <span>{forking ? "分叉中..." : "创建分叉会话"}</span>
                    </button>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          )}

          {/* Controlled Workstream Link Dialog */}
          <Dialog.Root
            open={workstreamModalOpen}
            onOpenChange={(nextOpen) => {
              if (nextOpen) {
                setWsDraftId(session.workstreamId ?? "");
                setWsDraftStageTag(session.stageTag ?? "");
                setWsDraftContextMode(session.contextMode ?? "standard");
                setWsIncludeSubtree(true);
              }
              setWorkstreamModalOpen(nextOpen);
            }}
          >
            <Dialog.Portal>
              <Dialog.Overlay className="radix-overlay" />
              <Dialog.Content
                className="radix-content"
                data-testid="workstream-link-dialog"
                style={{ maxWidth: 420, padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                    会话所属需求设置
                  </Dialog.Title>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    {session.workstreamId && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ color: "var(--status-danger)", height: 24 }}
                        disabled={savingWsLink}
                        onClick={() => void onDetachWorkstream()}
                      >
                        移出需求
                      </button>
                    )}
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        className="nous-icon-btn"
                        aria-label="关闭"
                      >
                        <X size={15} />
                      </button>
                    </Dialog.Close>
                  </div>
                </div>

                <Dialog.Description style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
                  调整当前会话的关联需求、阶段标签与上下文注入模式。
                </Dialog.Description>

                <div>
                  <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                    关联需求 (Workstream)
                  </label>
                  <select
                    className="ui-select"
                    value={wsDraftId}
                    onChange={(e) => setWsDraftId(e.target.value)}
                  >
                    <option value="">不归属需求（临时对话）</option>
                    {selectableWorkstreams.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.title}
                        {w.status === "archived" ? "（已归档）" : ""}
                      </option>
                    ))}
                  </select>
                </div>

                {wsDraftId && (
                  <>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        fontSize: 12.5,
                        color: "var(--text-primary)",
                        cursor: "pointer",
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-subtle)",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={wsIncludeSubtree}
                        onChange={(e) => setWsIncludeSubtree(e.target.checked)}
                      />
                      <span>
                        同时归入其全部子会话
                        {delegationChildCount > 0 ? `（含 ${delegationChildCount} 个子会话）` : ""}
                      </span>
                    </label>

                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        阶段标签（可选）
                      </label>
                      <input
                        className="ui-input"
                        style={{ height: 32, fontSize: 12.5 }}
                        placeholder="如：调研 / 方案 / 开发 / 修Bug / Review"
                        value={wsDraftStageTag}
                        onChange={(e) => setWsDraftStageTag(e.target.value)}
                      />
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
                        {WORKSTREAM_STAGE_PRESETS.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className={`ui-btn ui-btn-xs ${wsDraftStageTag === tag ? "ui-btn-selected" : ""}`}
                            style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                            onClick={() => setWsDraftStageTag(tag)}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)", marginBottom: 4 }}>
                        上下文注入模式
                      </label>
                      <div className="nous-segmented" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "standard"}
                          style={{ height: 28, fontSize: 12 }}
                          onClick={() => setWsDraftContextMode("standard")}
                        >
                          标准共享背景
                        </button>
                        <button
                          type="button"
                          className="nous-segmented-item"
                          data-active={wsDraftContextMode === "minimal"}
                          style={{ height: 28, fontSize: 12 }}
                          onClick={() => setWsDraftContextMode("minimal")}
                        >
                          极简独立视角
                        </button>
                      </div>
                    </div>
                  </>
                )}

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingTop: 8,
                    borderTop: "1px solid var(--border-hairline)",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {onQuickUpgradeToWorkstream && !session.workstreamId && (
                      <button
                        type="button"
                        data-testid="quick-upgrade-workstream-btn"
                        className="ui-btn ui-btn-sm"
                        disabled={savingWsLink}
                        onClick={() => void onQuickUpgradeToWorkstream()}
                        title="自动预填当前会话标题、摘要与关联 Worktree，一键创建并绑定新需求"
                      >
                        <Sparkles size={13} /> 一键升级为新需求
                      </button>
                    )}
                    {onPromoteToWorkstream && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-sm"
                        onClick={() => {
                          setWorkstreamModalOpen(false);
                          onPromoteToWorkstream(session);
                        }}
                      >
                        <Plus size={13} /> 自定义新建需求
                      </button>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Dialog.Close asChild>
                      <button type="button" className="ui-btn ui-btn-ghost ui-btn-sm" disabled={savingWsLink}>
                        取消
                      </button>
                    </Dialog.Close>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-sm"
                      disabled={savingWsLink}
                      onClick={() => void onSaveWorkstreamLink()}
                    >
                      {savingWsLink ? "保存中..." : "保存归属"}
                    </button>
                  </div>
                </div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </div>
      </header>

      {/* Read-only Historical Rollover Segment Banner */}
      {rolloverChainInfo.isViewingOlderSegment && (
        <div
          data-testid="rollover-historical-banner"
          style={{
            padding: "7px 14px",
            background: "var(--accent-soft)",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            fontSize: 12.5,
            color: "var(--text-primary)",
            flexShrink: 0,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <History size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            <span>
              正在只读回看滚新前的历史段
              {rolloverChainInfo.currentIdx >= 0 && rolloverChainInfo.segments.length > 1
                ? `（第 ${rolloverChainInfo.currentIdx + 1} / ${rolloverChainInfo.segments.length} 段）`
                : ""}
              ，该段已自动封存并续接至最新段。
            </span>
          </span>
          {rolloverChainInfo.targetLatestSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              onClick={() => onOpenSession(rolloverChainInfo.targetLatestSessionId!)}
            >
              回到最新段
            </button>
          )}
        </div>
      )}
    </>
  );
}
