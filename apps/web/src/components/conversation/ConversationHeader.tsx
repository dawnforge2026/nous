import { useMemo } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  Clock,
  FileText,
  GitBranch,
  GitCompare,
  GitFork,
  History,
  Info,
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import {
  formatNodeDisplay,
  getSessionDisplayTitle,
  WORKSTREAM_STAGE_PRESETS,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type SessionContextMode,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { formatRelativeTime, getSessionStatusMeta } from "../../lib/chat-stream.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { macDragRegionProps } from "../../lib/platform.js";
import { canForkSessionAtTurn } from "../../lib/rollback-ux.js";
import {
  getSessionDerivedStateMeta,
  resolveEffectiveDerivedState,
  type ContextWaterLevel,
} from "../../lib/rollover-chains.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import type { InspectorTab } from "../RightInspector.js";
import type { InspectorOpenContext } from "./helpers.js";

export interface RolloverChainInfo {
  segments: SessionSummary[];
  currentIdx: number;
  latestSegment: SessionSummary | null;
  isViewingOlderSegment: boolean;
  targetLatestSessionId: string | null;
}

export interface ConversationHeaderProps {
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
}

export function ConversationHeader({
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
}: ConversationHeaderProps) {
  const dragProps = useMemo(() => macDragRegionProps(Boolean(isMacOverlay)), [isMacOverlay]);
  const derivedState = useMemo(() => resolveEffectiveDerivedState(session), [session]);
  const derivedStateMeta = useMemo(() => getSessionDerivedStateMeta(derivedState), [derivedState]);
  const titleIme = useImeCompositionGuard();
  const displayTitle = getSessionDisplayTitle(session, bot?.name);
  const forkSourceSessionId =
    session.forkedFromSessionId ??
    (session.edgeKind === "fork" ? session.parentSessionId ?? null : null);
  const canForkHeader = canForkSessionAtTurn({ session, turnIndex: session.turnCount });

  return (
    <>
      {/* Unified 48px Contextual Header — container-query adaptive, Windows drag-safe (PR-A-P0-6, PR-C-2) */}
      <header
        className="nous-topbar nous-chat-topbar-container"
        {...dragProps}
        style={{
          height: "var(--topbar-height, 48px)",
          minHeight: "var(--topbar-height, 48px)",
          paddingTop: 0,
          paddingBottom: 0,
          paddingRight: 14,
          paddingLeft: Math.max(14, topBarLeftInset),
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          {...dragProps}
          style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1, height: "100%" }}
        >
          {/* Parent Session Breadcrumb when viewing child delegation or forked session (P1-06) */}
          {session.parentSessionId && onOpenSession && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs nous-touch-target"
              onClick={() => onOpenSession(forkSourceSessionId ?? session.parentSessionId!)}
              aria-label={session.edgeKind === "fork" ? "返回分叉源会话" : "返回发起委派的父会话"}
              title={session.edgeKind === "fork" ? "返回分叉源会话" : "返回发起委派的父会话"}
              style={{ flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {session.edgeKind === "fork" ? <GitFork size={13} /> : <ArrowLeft size={13} />}
              <span className="nous-chat-topbar-btn-label">
                {session.edgeKind === "fork" ? "源会话" : "返回父会话"}
              </span>
            </button>
          )}

          {/* Clickable Bot Avatar & Quick Jump Menu to BotHub (P1-09) */}
          {bot && onOpenBot ? (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  title={`跳转到 ${bot.name} 管理页`}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 8,
                    border: "none",
                    background: "var(--accent-soft)",
                    color: "var(--accent-primary)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 650,
                    fontSize: 12.5,
                    flexShrink: 0,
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
              style={{
                width: 28,
                height: 28,
                borderRadius: 8,
                background: "var(--accent-soft)",
                color: "var(--accent-primary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 650,
                fontSize: 12.5,
                flexShrink: 0,
              }}
            >
              {(bot?.name ?? "B").slice(0, 1).toUpperCase()}
            </div>
          )}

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
            <div
              {...dragProps}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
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
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                    {displayTitle}
                  </span>
                  <Pencil size={11} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                </button>
              )}

              {!editingTitle && onRefreshTitleFromGoal && (
                <button
                  type="button"
                  data-testid="refresh-title-from-goal-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs nous-chat-topbar-meta"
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
                    className={refreshingTitle ? "animate-spin" : undefined}
                    style={{ flexShrink: 0 }}
                  />
                </button>
              )}

              {session.workstreamId && (
                <button
                  type="button"
                  className="ui-badge ui-badge-accent nous-chat-topbar-meta"
                  style={{
                    border: "none",
                    cursor: onOpenWorkstream ? "pointer" : "default",
                    maxWidth: 176,
                    minWidth: 0,
                    overflow: "hidden",
                    flexShrink: 1,
                  }}
                  title={`所属需求：${linkedWorkstream?.title ?? session.workstreamId}${session.stageTag ? ` · 阶段：${session.stageTag}` : ""}${session.contextMode === "minimal" ? "（极简独立视角）" : ""}（点击打开需求视图）`}
                  onClick={() => onOpenWorkstream?.(session.workstreamId!)}
                >
                  <Layers size={10} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {linkedWorkstream?.title ?? session.workstreamId}
                    {session.stageTag ? ` · ${session.stageTag}` : ""}
                  </span>
                </button>
              )}

              {/* Calm status pill aligned with SessionDerivedState */}
              {derivedState !== "idle" && (
                <button
                  type="button"
                  data-testid="header-derived-state-pill"
                  data-derived-state={derivedState}
                  className={`ui-badge ${derivedStateMeta.badgeClass}`}
                  style={{
                    border: "none",
                    cursor: derivedState === "waiting_wakeup" ? "pointer" : "default",
                    flexShrink: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  onClick={() => {
                    if (derivedState === "waiting_wakeup") {
                      onOpenInspector("schedule");
                    }
                  }}
                  title={
                    derivedState === "waiting_wakeup"
                      ? "点击查看当前会话的定时 / 唤醒任务"
                      : derivedStateMeta.label
                  }
                >
                  <span className={`status-dot ${derivedStateMeta.dotClass}`} style={{ width: 6, height: 6 }} />
                  <span>{derivedStateMeta.shortLabel}</span>
                </button>
              )}
              {rolloverBadgeLabel && (
                <span
                  className="ui-badge mono nous-chat-topbar-meta"
                  style={{ flexShrink: 0 }}
                  title={`该逻辑对话已自动上下文滚新 ${effectiveRolloverCount} 次`}
                >
                  {rolloverBadgeLabel}
                </span>
              )}
              {forkSourceSessionId && (
                <button
                  type="button"
                  data-testid="fork-lineage-badge"
                  className="ui-badge mono nous-chat-topbar-meta"
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    maxWidth: 180,
                    overflow: "hidden",
                    border: "1px solid color-mix(in srgb, #8b5cf6 40%, transparent)",
                    background: "color-mix(in srgb, #8b5cf6 12%, transparent)",
                    color: "#7c3aed",
                    cursor: onOpenSession ? "pointer" : "default",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                  title={`Forked from ${forkSourceSessionId} @ Turn ${session.forkedAtTurn ?? 0}（点击跳转源会话）`}
                  onClick={() => onOpenSession?.(forkSourceSessionId)}
                >
                  <GitFork size={10} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    Forked from {forkSourceSessionId.slice(0, 12)} @ Turn {session.forkedAtTurn ?? 0}
                  </span>
                </button>
              )}
              <div {...dragProps} style={{ flex: "1 1 0px", minWidth: 8, alignSelf: "stretch" }} />
            </div>

            <div
              className="nous-chat-topbar-meta"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 11,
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
                    fontSize: 11,
                    flexShrink: 0,
                  }}
                  title={`进入 ${bot.name} BotHub`}
                >
                  {bot.name}
                </button>
              ) : (
                <span style={{ flexShrink: 0 }}>{bot?.name ?? session.botId}</span>
              )}
              <span style={{ flexShrink: 0 }}>·</span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                <span
                  className={`status-dot ${node?.status === "online" ? "online" : "offline"}`}
                  style={{ flexShrink: 0 }}
                />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {node ? formatNodeDisplay(node) : session.nodeId}
                </span>
              </span>
              {session.branchName && (
                <>
                  <span style={{ flexShrink: 0 }}>·</span>
                  <span
                    className="mono"
                    title={session.branchName}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    <GitBranch size={10} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {session.branchName}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right Topbar Actions: Context Water-Level Bar, Rollover Predecessor Dropdown, Workstream Popover, Context Toggles, and Mobile Overflow Menu */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {/* Context Window Water-Level Bar (§4.2 #3: green <65%, amber 65..79%, red >=80%; P2 #1: legacy unknown -> --) */}
          <div
            data-testid="context-water-level"
            data-level={contextWaterLevel.unknown ? "unknown" : contextWaterLevel.level}
            className="nous-chat-topbar-secondary"
            title={
              contextWaterLevel.unknown
                ? `历史会话暂无单步峰值记录（窗口上限 ${contextWaterLevel.window.toLocaleString()} tokens）`
                : `上下文单步峰值水位：${contextWaterLevel.peak.toLocaleString()} / ${contextWaterLevel.window.toLocaleString()} tokens (${contextWaterLevel.pct}%)${
                    contextWaterLevel.level === "critical"
                      ? " · 已达滚新水位阈值，下一轮将自动续接新章节"
                      : contextWaterLevel.level === "warn"
                        ? " · 达到 65% 上下文预警水位"
                        : ""
                  }`
            }
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 8px",
              borderRadius: 999,
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
              flexShrink: 0,
            }}
          >
            <div
              className="nous-water-level-bar"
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
                    : `${Math.max(contextWaterLevel.peak > 0 ? 4 : 0, contextWaterLevel.pct)}%`,
                }}
              />
            </div>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                color: contextWaterLevel.unknown
                  ? "var(--text-muted)"
                  : contextWaterLevel.level === "critical"
                    ? "var(--status-danger)"
                    : contextWaterLevel.level === "warn"
                      ? "var(--status-warn)"
                      : "var(--text-secondary)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {contextWaterLevel.unknown ? "--" : `${contextWaterLevel.pct}%`}
            </span>
          </div>

          {/* Rollover Predecessor Dropdown (`历史前序 (k-1 段)`) — PR-A-P0-3 */}
          {rolloverChainInfo.segments.length > 1 && onOpenSession && (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  data-testid="rollover-segments-trigger"
                  className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                  aria-label="历史前序分段"
                  title="切换查看该滚新链上的历史前序段"
                >
                  <History size={13} />
                  <span className="nous-chat-topbar-btn-label">
                    {rolloverChainInfo.isViewingOlderSegment && rolloverChainInfo.currentIdx >= 0
                      ? `第 ${rolloverChainInfo.currentIdx + 1}/${rolloverChainInfo.segments.length} 段`
                      : `历史前序 (${rolloverChainInfo.segments.length - 1} 段)`}
                  </span>
                  <ChevronDown size={11} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  className="radix-menu"
                  side="bottom"
                  align="end"
                  sideOffset={6}
                  style={{ minWidth: 240, maxHeight: 300, overflowY: "auto" }}
                >
                  <div style={{ padding: "5px 8px", fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
                    上下文滚新分段（共 {rolloverChainInfo.segments.length} 段）
                  </div>
                  {rolloverChainInfo.segments.map((seg, idx) => {
                    const isLatest = idx === rolloverChainInfo.segments.length - 1;
                    const isCurrent = seg.id === activeStreamSessionId;
                    const meta = getSessionStatusMeta(seg.status);
                    return (
                      <DropdownMenu.Item
                        key={seg.id}
                        className="radix-menu-item"
                        onSelect={() => {
                          if (!isCurrent) onOpenSession(seg.id);
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <span className={`status-dot ${meta.dotClass}`} style={{ flexShrink: 0 }} />
                          <span style={{ fontWeight: isCurrent ? 600 : 400 }}>
                            第 {idx + 1} 段{isLatest ? " · 最新" : ""}
                          </span>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {seg.turnCount} 轮 · {formatRelativeTime(seg.updatedAt)}
                          </span>
                        </span>
                        {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    );
                  })}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}

          {/* Non-destructive Fork Session Button */}
          {onOpenForkModal && canForkHeader && (
            <button
              type="button"
              data-testid="header-fork-session-btn"
              className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
              disabled={forking}
              aria-label="分叉当前会话"
              title="无损分叉当前会话（不修改原会话与原工作区）"
              onClick={() => onOpenForkModal(session.turnCount)}
            >
              <GitFork size={14} />
              <span className="nous-chat-topbar-btn-label">分叉</span>
            </button>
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
                      <GitFork size={15} color="#7c3aed" />
                      <span>从此分叉新会话（Turn {forkTargetTurn}）</span>
                    </Dialog.Title>
                    <Dialog.Close asChild>
                      <button type="button" className="ui-btn ui-btn-ghost ui-btn-xs" aria-label="关闭">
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
                        borderRadius: 8,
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

          {/* Workstream Link Button & Controlled Dialog (desktop + 390x844 mobile safe — FE-P1-2) */}
          <button
            type="button"
            data-testid="header-workstream-upgrade-btn"
            className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
            aria-label={session.workstreamId ? "调整所属需求" : "关联 / 升级为需求"}
            title={
              session.workstreamId
                ? "调整所属需求 / 阶段标签 / 上下文模式"
                : "关联已有需求，或一键升级为新需求（Workstream）"
            }
            onClick={onOpenWorkstreamModal}
          >
            <Layers size={14} color={session.workstreamId ? "var(--accent-primary)" : undefined} />
            <span className="nous-chat-topbar-btn-label">
              {session.workstreamId ? "需求" : "关联 / 升级为需求"}
            </span>
          </button>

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
                        className="ui-btn ui-btn-ghost ui-btn-xs"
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
                        borderRadius: 6,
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
                            className={`ui-btn ui-btn-xs ${wsDraftStageTag === tag ? "ui-btn-primary" : ""}`}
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

          {/* Hide duplicate Diff / 终端 / 速览 buttons in middle topbar when RightInspector is open (PR-C-2) */}
          {!inspectorOpen && (
            <>
              {(session.worktreePath || project?.repoPath) && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                  onClick={() => onOpenInspector("diff")}
                  aria-label="查看代码 Diff"
                  title="查看工作区实时 Diff 与时光机"
                >
                  <GitCompare size={14} />
                  <span className="nous-chat-topbar-btn-label">Diff</span>
                </button>
              )}
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                onClick={() => onOpenInspector("terminal", { nodeId: session.nodeId })}
                aria-label="打开终端"
                title="打开当前节点交互终端"
              >
                <Terminal size={14} />
                <span className="nous-chat-topbar-btn-label">终端</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-chat-topbar-secondary"
                onClick={() => onOpenInspector("info")}
                aria-label="查看速览"
                title="查看当前 Bot 知识速览与会话详情"
              >
                <Info size={14} />
                <span className="nous-chat-topbar-btn-label">速览</span>
              </button>
            </>
          )}

          {/* Responsive Overflow Menu (`⋯`) for narrow containers & mobile <640px with >=36px touch targets (PR-C-2) */}
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="chat-topbar-overflow-btn"
                className="ui-btn ui-btn-ghost ui-btn-sm nous-touch-target"
                aria-label="更多会话操作"
                title="更多操作"
                style={{ padding: "0 7px" }}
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
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Pencil size={13} /> 重命名会话
                  </span>
                </DropdownMenu.Item>
                {onRefreshTitleFromGoal && (
                  <DropdownMenu.Item
                    className="radix-menu-item nous-touch-target"
                    onSelect={() => void onRefreshTitleFromGoal()}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Sparkles size={13} /> 按当前目标更新标题
                    </span>
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("schedule")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Clock size={13} /> 定时 / 唤醒
                    {session.pendingWakeupsCount ? ` (${session.pendingWakeupsCount})` : ""}
                  </span>
                </DropdownMenu.Item>
                {onOpenForkModal && canForkHeader && (
                  <DropdownMenu.Item
                    className="radix-menu-item nous-touch-target"
                    onSelect={() => requestAnimationFrame(() => onOpenForkModal(session.turnCount))}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <GitFork size={13} /> 从此分叉新会话 (Fork)
                    </span>
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => {
                    setWsDraftId(session.workstreamId ?? "");
                    setWsDraftStageTag(session.stageTag ?? "");
                    setWsDraftContextMode(session.contextMode ?? "standard");
                    setWsIncludeSubtree(true);
                    requestAnimationFrame(() => setWorkstreamModalOpen(true));
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Layers size={13} /> {session.workstreamId ? "调整所属需求" : "归入需求"}
                  </span>
                </DropdownMenu.Item>
                {(session.worktreePath || project?.repoPath) && (
                  <>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("diff")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <GitCompare size={13} /> 查看代码 Diff
                      </span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      className="radix-menu-item nous-touch-target"
                      onSelect={() => onOpenInspector("files")}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <FileText size={13} /> 浏览仓库文件
                      </span>
                    </DropdownMenu.Item>
                  </>
                )}
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("terminal", { nodeId: session.nodeId })}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Terminal size={13} /> 打开交互终端
                  </span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="radix-menu-item nous-touch-target"
                  onSelect={() => onOpenInspector("info")}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Info size={13} /> Bot 知识速览
                  </span>
                </DropdownMenu.Item>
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
        </div>
      </header>

      {/* Read-only Historical Rollover Segment Banner (PR-A-P0-3) */}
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
