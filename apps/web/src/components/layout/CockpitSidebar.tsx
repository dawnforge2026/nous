import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Globe,
  Inbox,
  Layers,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Plus,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sun,
  X,
} from "lucide-react";
import {
  formatPlatformShort,
  getSessionDisplayTitle,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type ResolvedTheme,
  type SavedHubBookmark,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import type { MainRoute, SidebarSection } from "../../lib/app-routing.js";
import {
  classifyHubNetwork,
  formatShortcut,
  inspectorShortcutLabel,
  macDragRegionProps,
} from "../../lib/platform.js";
import {
  resolveChainAttention,
  type SessionAttentionSummary,
  type WorkstreamAttentionSummary,
} from "../../hooks/useCockpitSessions.js";
import {
  filterActiveFoldedChains,
  foldRolloverChains,
  formatRolloverBadge,
  getSessionDerivedStateMeta,
  getSessionStatusMeta,
  resolveEffectiveDerivedState,
  type FoldedSessionChain,
} from "../../lib/rollover-chains.js";
import type { LocalProfileSummary } from "../../lib/tauri-bridge.js";
import type { BotHubSubTab } from "../../views/BotHubView.js";
import { HubSwitcherPopover } from "./HubSwitcherPopover.js";
import { PlanMiniBadge, SidebarAttentionBadge, SidebarSessionRow } from "./SidebarSessionRow.js";

/**
 * Pure navigation-mode resolver for the top-left "待你处理" entry:
 * When the user is inside any non-inbox route (e.g. an active conversation), clicking
 * opens the non-disruptive slide-over Drawer WITHOUT changing the active route or
 * unmounting ConversationStage.
 */
export function resolveSidebarInboxClick(params: {
  routeKind: MainRoute["kind"];
  isMobileViewport?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  onCloseMobileDrawer?: () => void;
  onNavigate: (next: MainRoute) => void;
}): "drawer" | "navigate" {
  if (params.onOpenNeedsYouDrawer && params.routeKind !== "inbox") {
    params.onOpenNeedsYouDrawer();
    if (params.isMobileViewport) params.onCloseMobileDrawer?.();
    return "drawer";
  }
  params.onNavigate({ kind: "inbox" });
  return "navigate";
}

export interface CockpitSidebarProps {
  hubUrl: string;
  activeProfile: string;
  switchingHub: boolean;
  hubSwitcherOpen: boolean;
  onHubSwitcherOpenChange: (open: boolean) => void;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  isMacOverlay: boolean;
  isMobileViewport: boolean;
  resolvedTheme: ResolvedTheme;
  route: MainRoute;
  lastBotSubTab: BotHubSubTab;
  activeSession: SessionSummary | null;
  effectiveHighlightedSection: SidebarSection | null;
  activeWorkstreams: WorkstreamSummary[];
  archivedWorkstreams: WorkstreamSummary[];
  nonArchivedSessions: SessionSummary[];
  foldedNonArchivedChains: FoldedSessionChain<SessionSummary>[];
  tempSessionChains: FoldedSessionChain<SessionSummary>[];
  bots: BotSummary[];
  projects: ProjectSummary[];
  nodes: NodeSummary[];
  nodeById: Map<string, NodeSummary>;
  botById: Map<string, BotSummary>;
  inboxBadgeCount: number;
  pendingTakeoverCount: number;
  attentionBySessionId?: Map<string, SessionAttentionSummary>;
  attentionByWorkstreamId?: Map<string, WorkstreamAttentionSummary>;
  totalWorkstreamAttention?: number;
  pendingApprovalsByWorkstreamId: Map<string, number>;
  pendingApprovalSessionIds: Set<string>;
  totalWorkstreamPendingApprovals: number;
  needsYouDrawerOpen?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  wsConnected: boolean;
  onlineNodes: number;
  renamingSessionId: string | null;
  renameDraft: string;
  onChangeRenameDraft: (val: string) => void;
  onStartRename: (sess: SessionSummary) => void;
  onCancelRename: () => void;
  onCommitRename: (sess: SessionSummary) => Promise<void>;
  onTogglePinSession: (sess: SessionSummary) => Promise<void>;
  onArchiveSession: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
  onDeleteSession: (sess: SessionSummary, chainAllIds?: readonly string[]) => Promise<void>;
  onNavigate: (next: MainRoute, opts?: { sidebarSection?: SidebarSection | null }) => void;
  onToggleTheme: () => void;
  onHideSidebar: () => void;
  onCloseMobileDrawer: () => void;
  onOpenCmdk: () => void;
  onOpenCreateWorkstream: () => void;
  onOpenCreateBot: () => void;
  onOpenCreateProject: () => void;
  onCreateSessionForBot: (botId: string) => Promise<void>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onDisconnect: () => Promise<void>;
}

export function CockpitSidebar({
  hubUrl,
  activeProfile,
  switchingHub,
  hubSwitcherOpen,
  onHubSwitcherOpenChange,
  localProfiles,
  savedHubs,
  isMacOverlay,
  isMobileViewport,
  resolvedTheme,
  route,
  lastBotSubTab,
  activeSession,
  effectiveHighlightedSection,
  activeWorkstreams,
  archivedWorkstreams,
  nonArchivedSessions,
  foldedNonArchivedChains,
  tempSessionChains,
  bots,
  projects,
  nodes,
  nodeById,
  botById,
  inboxBadgeCount,
  pendingTakeoverCount,
  attentionBySessionId,
  attentionByWorkstreamId,
  totalWorkstreamAttention,
  pendingApprovalsByWorkstreamId,
  pendingApprovalSessionIds,
  totalWorkstreamPendingApprovals,
  needsYouDrawerOpen = false,
  onOpenNeedsYouDrawer,
  wsConnected,
  onlineNodes,
  renamingSessionId,
  renameDraft,
  onChangeRenameDraft,
  onStartRename,
  onCancelRename,
  onCommitRename,
  onTogglePinSession,
  onArchiveSession,
  onDeleteSession,
  onNavigate,
  onToggleTheme,
  onHideSidebar,
  onCloseMobileDrawer,
  onOpenCmdk,
  onOpenCreateWorkstream,
  onOpenCreateBot,
  onOpenCreateProject,
  onCreateSessionForBot,
  onConnectLocalProfile,
  onConnectSavedHub,
  onDisconnect,
}: CockpitSidebarProps) {
  const [workstreamsExpanded, setWorkstreamsExpanded] = useState(true);
  const [showArchivedWorkstreams, setShowArchivedWorkstreams] = useState(false);
  const [recentExpanded, setRecentExpanded] = useState(true);
  const [showAllTempSessions, setShowAllTempSessions] = useState(false);
  const [botsExpanded, setBotsExpanded] = useState(true);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [expandedWorkstreamIds, setExpandedWorkstreamIds] = useState<Record<string, boolean>>({});
  const [expandedBotIds, setExpandedBotIds] = useState<Record<string, boolean>>({});
  const [expandedAllBotSessionIds, setExpandedAllBotSessionIds] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [httpWarningDismissedFor, setHttpWarningDismissedFor] = useState<string | null>(null);

  const hubNetworkKind = classifyHubNetwork(hubUrl);
  const showPublicHttpWarning =
    hubNetworkKind === "public_http" && httpWarningDismissedFor !== hubUrl;
  const visibleTempChains = showAllTempSessions
    ? tempSessionChains
    : tempSessionChains.slice(0, 6);

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        background: "var(--bg-sidebar)",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
      }}
    >
      {/* Top 48px Brand + Multi-Hub Switcher Popover + Theme/Collapse controls (P1-01, P1-03, PR-C-2) */}
      <div
        className="nous-topbar"
        {...macDragRegionProps(isMacOverlay)}
        style={{
          paddingLeft: isMacOverlay ? 78 : 10,
          paddingRight: 8,
          gap: 4,
        }}
      >
        <HubSwitcherPopover
          open={hubSwitcherOpen}
          onOpenChange={onHubSwitcherOpenChange}
          hubUrl={hubUrl}
          activeProfile={activeProfile}
          switchingHub={switchingHub}
          hubNetworkKind={hubNetworkKind}
          localProfiles={localProfiles}
          savedHubs={savedHubs}
          onConnectLocalProfile={onConnectLocalProfile}
          onConnectSavedHub={onConnectSavedHub}
          onOpenSettings={() => onNavigate({ kind: "settings" })}
          onDisconnect={onDisconnect}
        />

        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          {/* Hide duplicate theme button inside mobile drawer (already in mobile top header, P2-4) */}
          {!isMobileViewport && (
            <>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={onToggleTheme}
                title="切换浅色 / 深色主题"
              >
                {resolvedTheme === "light" ? <Moon size={14} /> : <Sun size={14} />}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={onHideSidebar}
                title={`折叠侧边栏 (${formatShortcut("B")})`}
                aria-label="折叠侧边栏"
              >
                <PanelLeftClose size={14} />
              </button>
            </>
          )}
          {isMobileViewport && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              onClick={onCloseMobileDrawer}
              aria-label="关闭菜单"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Top Pinned Non-Scrolling Navigation (Search, 待你处理, 需求 / Workstreams) (PR-C-3) */}
      <div
        style={{
          padding: "8px 8px 8px",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 4,
          borderBottom: "1px solid var(--border-hairline)",
        }}
      >
        <button
          id="cmdk-trigger-btn"
          type="button"
          onClick={onOpenCmdk}
          style={{
            width: "100%",
            height: 32,
            padding: "0 10px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            color: "var(--text-muted)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 12.5,
            cursor: "pointer",
            marginBottom: 2,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <Search size={13} />
            <span>搜索 / 快捷命令...</span>
          </span>
          {!isMobileViewport && (
            <kbd className="mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
              {formatShortcut("K")}
            </kbd>
          )}
        </button>

        {/* 待你处理 (Needs You Unified Inbox — opens non-disruptive drawer when inside another route) */}
        <button
          id="nav-inbox"
          type="button"
          className="sidebar-nav-item"
          data-active={route.kind === "inbox" || Boolean(needsYouDrawerOpen)}
          style={{ padding: "6px 10px" }}
          onClick={() =>
            resolveSidebarInboxClick({
              routeKind: route.kind,
              isMobileViewport,
              onOpenNeedsYouDrawer,
              onCloseMobileDrawer,
              onNavigate,
            })
          }
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Inbox size={15} />
            <span>待你处理</span>
          </span>
          {inboxBadgeCount > 0 && <span className="ui-badge ui-badge-danger">{inboxBadgeCount}</span>}
        </button>

        {/* 需求 / Workstreams (Overview & Archive Library) */}
        <button
          id="nav-workstreams"
          type="button"
          className="sidebar-nav-item"
          data-active={route.kind === "workstreams"}
          style={{ padding: "6px 10px" }}
          onClick={() => onNavigate({ kind: "workstreams" })}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Layers size={15} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              需求 / Workstreams
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {(totalWorkstreamAttention ?? totalWorkstreamPendingApprovals) > 0 && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ padding: "0 5px", fontSize: 10.5, display: "inline-flex", alignItems: "center", gap: 2 }}
                title={`${totalWorkstreamAttention ?? totalWorkstreamPendingApprovals} 条需求相关待你处理`}
              >
                <ShieldAlert size={10} />
                {totalWorkstreamAttention ?? totalWorkstreamPendingApprovals}
              </span>
            )}
            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
              {activeWorkstreams.length}
            </span>
          </span>
        </button>
      </div>

      {/* Scrollable Navigation Tree with subtle bottom fade mask (PR-C-3) */}
      <div
        className="nous-sidebar-scroll-fade"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "8px 8px 20px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {/* 1. 进行中需求 (Active Workstreams with folded logical task chains & micro Plan progress) */}
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "2px 6px 4px",
              fontSize: 11,
              fontWeight: 650,
              color: "var(--text-muted)",
              letterSpacing: "0.03em",
            }}
          >
            <button
              type="button"
              onClick={() => setWorkstreamsExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "inherit",
                fontWeight: "inherit",
                fontSize: "inherit",
                cursor: "pointer",
              }}
            >
              {workstreamsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>进行中需求 ({activeWorkstreams.length})</span>
            </button>
            <button
              id="sidebar-create-workstream-btn"
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={onOpenCreateWorkstream}
              title="新建需求 / Workstream"
              aria-label="新建需求 / Workstream"
            >
              <Plus size={12} />
            </button>
          </div>

          {workstreamsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {activeWorkstreams.map((ws) => {
                const wsRawSessions = nonArchivedSessions.filter((s) => s.workstreamId === ws.id);
                const wsChains = filterActiveFoldedChains(foldRolloverChains(wsRawSessions));
                const wsAttention = attentionByWorkstreamId?.get(ws.id) ?? null;
                const wsPendingApprovals = pendingApprovalsByWorkstreamId.get(ws.id) ?? 0;
                const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
                const isActiveSessionWs =
                  route.kind === "session" &&
                  activeSession?.workstreamId === ws.id &&
                  effectiveHighlightedSection === "workstream";
                const isExpanded = expandedWorkstreamIds[ws.id] ?? isActiveSessionWs;
                const activeLogicalCount =
                  wsChains.filter((c) => c.latest.status !== "closed").length ||
                  wsChains.length ||
                  ws.activeSessionCount;

                return (
                  <div key={ws.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isWsActive}
                      style={{ alignItems: "center" }}
                    >
                      {wsChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedWorkstreamIds((prev) => ({ ...prev, [ws.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${ws.title} 阶段会话` : `展开 ${ws.title} 阶段会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
                      )}
                      <button
                        type="button"
                        onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
                        title={
                          wsAttention && wsAttention.total > 0
                            ? `${ws.title} · ${wsAttention.breakdownText}`
                            : ws.title
                        }
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 8px 6px 3px",
                          color: isWsActive || isActiveSessionWs ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isWsActive ? 600 : isActiveSessionWs ? 550 : 450,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <Layers
                            size={13}
                            color={isWsActive || isActiveSessionWs ? "var(--accent-primary)" : "var(--text-muted)"}
                            style={{ flexShrink: 0 }}
                          />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {ws.title}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                          {wsAttention && wsAttention.total > 0 ? (
                            <SidebarAttentionBadge
                              attention={wsAttention}
                              compact={true}
                              testId="sidebar-workstream-attention-badge"
                            />
                          ) : wsPendingApprovals > 0 ? (
                            <span
                              className="ui-badge ui-badge-warn"
                              style={{ padding: "0 4px", fontSize: 10, display: "inline-flex", alignItems: "center", gap: 2 }}
                              title={`${wsPendingApprovals} 条待审批`}
                            >
                              <span className="status-dot warn" style={{ width: 5, height: 5 }} />
                              {wsPendingApprovals}
                            </span>
                          ) : null}
                          {activeLogicalCount > 0 && (
                            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                              {activeLogicalCount}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>

                    {isExpanded && wsChains.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {wsChains.slice(0, 8).map((chain) => {
                          const ss = chain.latest;
                          const active =
                            route.kind === "session" &&
                            effectiveHighlightedSection === "workstream" &&
                            chain.allIds.includes(route.sessionId);
                          const chainAttention = resolveChainAttention(
                            chain.allIds,
                            attentionBySessionId,
                          );
                          const hasChainAttention = Boolean(chainAttention && chainAttention.total > 0);
                          const baseDerived = resolveEffectiveDerivedState(ss);
                          const effectiveDerived =
                            hasChainAttention && baseDerived !== "closed" ? "needs_you" : baseDerived;
                          const derivedMeta = getSessionDerivedStateMeta(effectiveDerived);
                          const botName = botById.get(ss.botId)?.name;
                          const hasChainApproval = chain.allIds.some((id) =>
                            pendingApprovalSessionIds.has(id),
                          );
                          const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
                          const wsSessTitle = getSessionDisplayTitle(ss, botName);
                          const statusLabel =
                            hasChainAttention && chainAttention
                              ? `${derivedMeta.label} (${chainAttention.breakdownText})`
                              : effectiveDerived === "closed"
                                ? getSessionStatusMeta(ss.status).label
                                : derivedMeta.label;
                          return (
                            <button
                              key={`${ws.id}-${chain.logicalLaneId}`}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "space-between", gap: 6 }}
                              onClick={() =>
                                onNavigate(
                                  { kind: "session", sessionId: ss.id },
                                  { sidebarSection: "workstream" },
                                )
                              }
                              title={
                                chain.rolloverCount > 0
                                  ? `${wsSessTitle} · ${statusLabel} · Gen#${chain.generationIndex} (${rolloverBadge})`
                                  : `${wsSessTitle} · ${statusLabel}`
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                                <span
                                  className={`status-dot ${derivedMeta.dotClass}`}
                                  style={{ flexShrink: 0 }}
                                  title={statusLabel}
                                />
                                {ss.stageTag && (
                                  <span
                                    className="ui-badge"
                                    style={{ padding: "0 4px", fontSize: 10, flexShrink: 0 }}
                                  >
                                    {ss.stageTag}
                                  </span>
                                )}
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {wsSessTitle}
                                </span>
                              </span>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                {hasChainAttention && chainAttention ? (
                                  <SidebarAttentionBadge
                                    attention={chainAttention}
                                    derivedStateAttr={effectiveDerived}
                                  />
                                ) : hasChainApproval ? (
                                  <span
                                    className="ui-badge ui-badge-warn"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title="存在待审批操作"
                                  >
                                    待审
                                  </span>
                                ) : derivedMeta.showPillInSidebar ? (
                                  <span
                                    className={`ui-badge ${derivedMeta.badgeClass}`}
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title={statusLabel}
                                  >
                                    {derivedMeta.shortLabel}
                                  </span>
                                ) : null}
                                <PlanMiniBadge sess={ss} />
                                {chain.rolloverCount > 0 && (
                                  <span
                                    className="ui-badge mono"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
                                  >
                                    {rolloverBadge}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                        {wsChains.length > 8 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)" }}
                            onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
                          >
                            查看全部 {wsChains.length} 条任务链…
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {activeWorkstreams.length === 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ justifyContent: "flex-start" }}
                  onClick={onOpenCreateWorkstream}
                >
                  <Plus size={12} /> 新建第一个需求
                </button>
              )}

              {archivedWorkstreams.length > 0 && (
                <div style={{ marginTop: 2 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{
                      width: "100%",
                      justifyContent: "space-between",
                      fontSize: 11,
                      color: "var(--text-muted)",
                      padding: "0 8px",
                    }}
                    onClick={() => setShowArchivedWorkstreams((v) => !v)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <Archive size={11} />
                      <span>已归档 ({archivedWorkstreams.length})</span>
                    </span>
                    {showArchivedWorkstreams ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                  {showArchivedWorkstreams && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 1, marginTop: 2, paddingLeft: 6 }}>
                      {archivedWorkstreams.map((ws) => {
                        const isWsActive = route.kind === "workstream" && route.workstreamId === ws.id;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            className="sidebar-nav-item"
                            data-active={isWsActive}
                            style={{ padding: "5px 8px", fontSize: 12, opacity: isWsActive ? 1 : 0.72 }}
                            onClick={() => onNavigate({ kind: "workstream", workstreamId: ws.id })}
                            title={ws.title}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              <Archive size={11} style={{ flexShrink: 0 }} />
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {ws.title}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 2. 临时对话 Section — ONLY unbound (`workstreamId == null`) folded chains (PR-C-3) */}
        {tempSessionChains.length > 0 && (
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "2px 6px 4px",
                fontSize: 11,
                fontWeight: 650,
                color: "var(--text-muted)",
                letterSpacing: "0.03em",
              }}
            >
              <button
                type="button"
                onClick={() => setRecentExpanded((v) => !v)}
                style={{
                  border: "none",
                  background: "transparent",
                  padding: 0,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  color: "inherit",
                  fontWeight: "inherit",
                  fontSize: "inherit",
                  cursor: "pointer",
                }}
              >
                {recentExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>临时对话 ({tempSessionChains.length})</span>
              </button>
            </div>
            {recentExpanded && (
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                {visibleTempChains.map((chain) => {
                  const sess = chain.latest;
                  return (
                    <SidebarSessionRow
                      key={`temp-${chain.logicalLaneId}`}
                      chain={chain}
                      section="temp"
                      showBotBadge={true}
                      active={
                        route.kind === "session" &&
                        effectiveHighlightedSection === "temp" &&
                        chain.allIds.includes(route.sessionId)
                      }
                      botName={botById.get(sess.botId)?.name}
                      attention={resolveChainAttention(chain.allIds, attentionBySessionId)}
                      isRenaming={renamingSessionId === sess.id}
                      renameDraft={renameDraft}
                      onChangeRenameDraft={onChangeRenameDraft}
                      onStartRename={onStartRename}
                      onCancelRename={onCancelRename}
                      onCommitRename={onCommitRename}
                      onNavigate={onNavigate}
                      onTogglePin={onTogglePinSession}
                      onArchive={onArchiveSession}
                      onDelete={onDeleteSession}
                    />
                  );
                })}
                {tempSessionChains.length > 6 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)", paddingLeft: 8 }}
                    onClick={() => setShowAllTempSessions((v) => !v)}
                  >
                    {showAllTempSessions
                      ? "收起临时对话"
                      : `展开剩余 ${tempSessionChains.length - 6} 条`}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 3. BOTS 军团 Section — folded chains matching BotHub count + expandable overflow (PR-A-P0-3, PR-C-3) */}
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "2px 6px 4px",
              fontSize: 11,
              fontWeight: 650,
              color: "var(--text-muted)",
              letterSpacing: "0.03em",
            }}
          >
            <button
              type="button"
              onClick={() => setBotsExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "inherit",
                fontWeight: "inherit",
                fontSize: "inherit",
                cursor: "pointer",
              }}
            >
              {botsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>BOTS 军团 ({bots.length})</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={onOpenCreateBot}
              title="新建 Bot"
            >
              <Plus size={12} />
            </button>
          </div>

          {botsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {bots.map((bot) => {
                const bNode = nodeById.get(bot.defaultNodeId);
                const botChains = foldedNonArchivedChains.filter((c) => c.latest.botId === bot.id);
                const runningCount = botChains.filter(
                  (c) => c.latest.status === "running" || c.latest.status === "checkpointing",
                ).length;
                const botAllIds = botChains.flatMap((c) => c.allIds);
                const botAttention = resolveChainAttention(botAllIds, attentionBySessionId);
                let attentionChainCount = 0;
                for (const chain of botChains) {
                  const chainAttn = resolveChainAttention(chain.allIds, attentionBySessionId);
                  if (
                    (chainAttn && chainAttn.total > 0) ||
                    resolveEffectiveDerivedState(chain.latest) === "needs_you"
                  ) {
                    attentionChainCount += 1;
                  }
                }
                const waitingCount = attentionChainCount;
                const interruptedCount = botChains.filter(
                  (c) => c.latest.status === "interrupted_unknown",
                ).length;
                const isBotRoute = route.kind === "bot" && route.botId === bot.id;
                const isActiveSessionBot =
                  route.kind === "session" &&
                  activeSession?.botId === bot.id &&
                  effectiveHighlightedSection === "bot";
                const isExpanded = expandedBotIds[bot.id] ?? isActiveSessionBot;
                const showAllForBot = Boolean(expandedAllBotSessionIds[bot.id]);
                const displayedBotChains = showAllForBot ? botChains : botChains.slice(0, 5);
                const dotClass =
                  waitingCount > 0
                    ? "warn"
                    : interruptedCount > 0
                      ? "danger"
                      : runningCount > 0
                        ? "running"
                        : bNode?.status === "online"
                          ? "online"
                          : "offline";

                return (
                  <div key={bot.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isBotRoute}
                      style={{ alignItems: "center" }}
                    >
                      {botChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedBotIds((prev) => ({ ...prev, [bot.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${bot.name} 会话` : `展开 ${bot.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          const nextSubTab = route.kind === "bot" ? lastBotSubTab : "chats";
                          onNavigate({ kind: "bot", botId: bot.id, subTab: nextSubTab });
                        }}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 6px 6px 3px",
                          color: isBotRoute || isActiveSessionBot ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isBotRoute ? 600 : isActiveSessionBot ? 550 : 450,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <span className={`status-dot ${dotClass}`} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {bot.name}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                          {botAttention && botAttention.total > 0 && (
                            <SidebarAttentionBadge
                              attention={botAttention}
                              compact={true}
                              testId="sidebar-bot-attention-badge"
                            />
                          )}
                          {bNode && (
                            <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                              {formatPlatformShort(bNode.platform)}
                            </span>
                          )}
                          {botChains.length > 0 && (
                            <span
                              className={`ui-badge ${waitingCount > 0 ? "ui-badge-warn" : runningCount > 0 ? "ui-badge-accent" : ""}`}
                              style={{ padding: "0 5px", fontSize: 10.5 }}
                            >
                              {botChains.length}
                            </span>
                          )}
                        </span>
                      </button>

                      <div className="sidebar-row-actions">
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          style={{ height: 20, width: 20, padding: 0 }}
                          title={`与 ${bot.name} 新建对话`}
                          aria-label={`与 ${bot.name} 新建对话`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onCreateSessionForBot(bot.id);
                          }}
                        >
                          <Plus size={12} />
                        </button>
                      </div>
                    </div>

                    {isExpanded && botChains.length > 0 && (
                      <div style={{ paddingLeft: 14, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {displayedBotChains.map((chain) => {
                          const sess = chain.latest;
                          return (
                            <SidebarSessionRow
                              key={`bot-${chain.logicalLaneId}`}
                              chain={chain}
                              section="bot"
                              active={
                                route.kind === "session" &&
                                effectiveHighlightedSection === "bot" &&
                                chain.allIds.includes(route.sessionId)
                              }
                              botName={botById.get(sess.botId)?.name}
                              attention={resolveChainAttention(chain.allIds, attentionBySessionId)}
                              isRenaming={renamingSessionId === sess.id}
                              renameDraft={renameDraft}
                              onChangeRenameDraft={onChangeRenameDraft}
                              onStartRename={onStartRename}
                              onCancelRename={onCancelRename}
                              onCommitRename={onCommitRename}
                              onNavigate={onNavigate}
                              onTogglePin={onTogglePinSession}
                              onArchive={onArchiveSession}
                              onDelete={onDeleteSession}
                            />
                          );
                        })}
                        {botChains.length > 5 && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            style={{ justifyContent: "flex-start", fontSize: 11, color: "var(--text-muted)", paddingLeft: 8 }}
                            onClick={() =>
                              setExpandedAllBotSessionIds((prev) => ({
                                ...prev,
                                [bot.id]: !showAllForBot,
                              }))
                            }
                          >
                            {showAllForBot ? "收起多余会话" : `展开剩余 ${botChains.length - 5} 条`}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {bots.length === 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ justifyContent: "flex-start" }}
                  onClick={onOpenCreateBot}
                >
                  <Plus size={12} /> 新建第一个 Bot
                </button>
              )}
            </div>
          )}
        </div>

        {/* 4. PROJECTS 项目 Section (equal-width chevron spacer for vertical title alignment, folded sessions) */}
        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "2px 6px 4px",
              fontSize: 11,
              fontWeight: 650,
              color: "var(--text-muted)",
              letterSpacing: "0.03em",
            }}
          >
            <button
              type="button"
              onClick={() => setProjectsExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                color: "inherit",
                fontWeight: "inherit",
                fontSize: "inherit",
                cursor: "pointer",
              }}
            >
              {projectsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>PROJECTS 项目 ({projects.length})</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={onOpenCreateProject}
              title="添加 Git 项目仓库"
            >
              <Plus size={12} />
            </button>
          </div>

          {projectsExpanded && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {projects.map((proj) => {
                const projChains = filterActiveFoldedChains(
                  foldRolloverChains(nonArchivedSessions.filter((s) => s.projectId === proj.id)),
                );
                const projAttention = resolveChainAttention(
                  projChains.flatMap((c) => c.allIds),
                  attentionBySessionId,
                );
                const isProjActive = route.kind === "project" && route.projectId === proj.id;
                const isExpanded = expandedProjectIds[proj.id] ?? false;
                const pNode = nodeById.get(proj.nodeId);
                const nodeOnline = proj.nodeOnline ?? pNode?.status === "online";
                const sessionCount = projChains.length || (proj.activeSessionCount ?? 0);

                return (
                  <div key={proj.id}>
                    <div
                      className="sidebar-session-row"
                      data-active={isProjActive}
                      style={{ alignItems: "center" }}
                    >
                      {projChains.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedProjectIds((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                          }
                          aria-label={isExpanded ? `收起 ${proj.name} 会话` : `展开 ${proj.name} 会话`}
                          style={{
                            border: "none",
                            background: "transparent",
                            width: 19,
                            height: 24,
                            padding: 0,
                            cursor: "pointer",
                            color: "var(--text-faint)",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 19, flexShrink: 0 }} />
                      )}
                      <button
                        type="button"
                        onClick={() => onNavigate({ kind: "project", projectId: proj.id })}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          border: "none",
                          background: "transparent",
                          padding: "6px 8px 6px 3px",
                          color: isProjActive ? "var(--accent-primary)" : "var(--text-primary)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                          fontSize: 13,
                          fontWeight: isProjActive ? 600 : 450,
                          cursor: "pointer",
                          textAlign: "left",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <FolderGit2
                            size={13}
                            color={nodeOnline ? "var(--accent-teal)" : "var(--text-faint)"}
                            style={{ flexShrink: 0 }}
                          />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {proj.name}
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {projAttention && projAttention.total > 0 && (
                            <SidebarAttentionBadge
                              attention={projAttention}
                              compact={true}
                              testId="sidebar-project-attention-badge"
                            />
                          )}
                          {pNode && (
                            <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>
                              {formatPlatformShort(pNode.platform)}
                            </span>
                          )}
                          {sessionCount > 0 && (
                            <span className="ui-badge" style={{ padding: "0 5px", fontSize: 10.5 }}>
                              {sessionCount}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>

                    {isExpanded && projChains.length > 0 && (
                      <div style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 1, marginTop: 1 }}>
                        {projChains.slice(0, 6).map((chain) => {
                          const ps = chain.latest;
                          const active =
                            route.kind === "session" &&
                            effectiveHighlightedSection === "project" &&
                            chain.allIds.includes(route.sessionId);
                          const chainAttention = resolveChainAttention(
                            chain.allIds,
                            attentionBySessionId,
                          );
                          const hasChainAttention = Boolean(chainAttention && chainAttention.total > 0);
                          const baseDerived = resolveEffectiveDerivedState(ps);
                          const effectiveDerived =
                            hasChainAttention && baseDerived !== "closed" ? "needs_you" : baseDerived;
                          const derivedMeta = getSessionDerivedStateMeta(effectiveDerived);
                          const rolloverBadge = formatRolloverBadge(chain.rolloverCount);
                          const projSessLabel = ps.branchName || getSessionDisplayTitle(ps);
                          const statusLabel =
                            hasChainAttention && chainAttention
                              ? `${derivedMeta.label} (${chainAttention.breakdownText})`
                              : effectiveDerived === "closed"
                                ? getSessionStatusMeta(ps.status).label
                                : derivedMeta.label;
                          return (
                            <button
                              key={`${proj.id}-${chain.logicalLaneId}`}
                              type="button"
                              className="sidebar-nav-item"
                              data-active={active}
                              style={{ padding: "5px 8px", fontSize: 12, justifyContent: "space-between", gap: 6 }}
                              onClick={() =>
                                onNavigate(
                                  { kind: "session", sessionId: ps.id },
                                  { sidebarSection: "project" },
                                )
                              }
                              title={
                                chain.rolloverCount > 0
                                  ? `${projSessLabel} · ${statusLabel} · Gen#${chain.generationIndex} (${rolloverBadge})`
                                  : `${projSessLabel} · ${statusLabel}`
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                <span
                                  className={`status-dot ${derivedMeta.dotClass}`}
                                  style={{ flexShrink: 0 }}
                                  title={statusLabel}
                                />
                                <GitBranch size={11} style={{ flexShrink: 0 }} />
                                <span
                                  className="mono"
                                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {projSessLabel}
                                </span>
                              </span>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                                {hasChainAttention && chainAttention && (
                                  <SidebarAttentionBadge
                                    attention={chainAttention}
                                    derivedStateAttr={effectiveDerived}
                                  />
                                )}
                                <PlanMiniBadge sess={ps} />
                                {chain.rolloverCount > 0 && (
                                  <span
                                    className="ui-badge mono"
                                    style={{ padding: "0 4px", fontSize: 10 }}
                                    title={`同 Bot 上下文滚新 ${chain.rolloverCount} 次 · 当前 Gen#${chain.generationIndex}（共 ${chain.segmentCount} 代会话）`}
                                  >
                                    {rolloverBadge}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ justifyContent: "flex-start", marginTop: 2 }}
                onClick={onOpenCreateProject}
              >
                <Plus size={12} /> 添加项目 / 仓库
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Utility Dock (Browser, Observatory, Nodes Status, Settings — all with active highlight styling) */}
      <div
        style={{
          borderTop: "1px solid var(--border-hairline)",
          padding: "8px 8px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 4,
          flexShrink: 0,
        }}
      >
        {/* P1-04: Dismissible warning ONLY for public_http — ZERO permanent orange bar for RFC1918 LAN / Tailscale */}
        {showPublicHttpWarning && (
          <div
            style={{
              padding: "4px 6px 4px 8px",
              borderRadius: 7,
              background: "var(--status-warn-bg)",
              color: "var(--status-warn)",
              fontSize: 11,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 5,
            }}
            title="当前为公网明文 HTTP 连接；建议启用 HTTPS 反代或 Tailscale"
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
              <AlertTriangle size={11} style={{ flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                公网明文 HTTP
              </span>
            </span>
            <button
              type="button"
              aria-label="关闭明文警告"
              onClick={() => setHttpWarningDismissedFor(hubUrl)}
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
                padding: 1,
                display: "inline-flex",
              }}
            >
              <X size={11} />
            </button>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(0, 0.8fr)", gap: 4 }}>
          <button
            id="nav-browser"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "browser"}
            title="查看远端节点浏览器登录态，或接管 Bot 正在操作的页面完成登录/验证"
            style={{
              justifyContent: "flex-start",
              minWidth: 0,
              background: route.kind === "browser" ? "var(--bg-active)" : undefined,
              color: route.kind === "browser" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "browser" ? 600 : undefined,
            }}
            onClick={() => onNavigate({ kind: "browser" })}
          >
            <Globe size={13} style={{ flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              浏览器接管
            </span>
            {pendingTakeoverCount > 0 && (
              <span
                className="ui-badge ui-badge-warn"
                style={{ marginLeft: "auto", padding: "0 5px", minWidth: 16, textAlign: "center", flexShrink: 0 }}
              >
                {pendingTakeoverCount}
              </span>
            )}
          </button>
          <button
            id="nav-observatory"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "observatory"}
            style={{
              justifyContent: "flex-start",
              minWidth: 0,
              background: route.kind === "observatory" ? "var(--bg-active)" : undefined,
              color: route.kind === "observatory" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "observatory" ? 600 : undefined,
            }}
            onClick={() => onNavigate({ kind: "observatory" })}
          >
            <Activity size={13} style={{ flexShrink: 0 }} />
            <span>观测</span>
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <button
            id="nav-nodes-pill"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "nodes"}
            style={{
              flex: 1,
              justifyContent: "flex-start",
              background: route.kind === "nodes" ? "var(--bg-active)" : undefined,
              color: route.kind === "nodes" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "nodes" ? 600 : undefined,
            }}
            title={
              hubNetworkKind === "private_lan"
                ? `局域网直连 · ${hubUrl}`
                : `Hub 地址 · ${hubUrl}`
            }
            onClick={() => onNavigate({ kind: "nodes" })}
          >
            <span
              className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`}
            />
            <Server size={12} />
            <span>
              {onlineNodes}/{nodes.length} 节点在线
            </span>
          </button>

          <button
            id="nav-settings"
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-active={route.kind === "settings"}
            style={{
              background: route.kind === "settings" ? "var(--bg-active)" : undefined,
              color: route.kind === "settings" ? "var(--accent-primary)" : undefined,
              fontWeight: route.kind === "settings" ? 600 : undefined,
            }}
            onClick={() => onNavigate({ kind: "settings" })}
            title={`系统设置与全局规则 (${formatShortcut(",")})`}
          >
            <Settings size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

export interface CollapsedSidebarRailProps {
  isMacOverlay: boolean;
  route: MainRoute;
  inboxBadgeCount: number;
  totalWorkstreamAttention?: number;
  totalWorkstreamPendingApprovals: number;
  pendingTakeoverCount: number;
  wsConnected: boolean;
  onlineNodes: number;
  totalNodes: number;
  inspectorOpen: boolean;
  needsYouDrawerOpen?: boolean;
  onOpenNeedsYouDrawer?: () => void;
  onExpandSidebar: () => void;
  onOpenCmdk: () => void;
  onNavigate: (next: MainRoute) => void;
  onToggleInspector: () => void;
}

/**
 * Persistent slim left rail when desktop sidebar is hidden via Cmd/Ctrl+B
 * (PR-C-2: >= 78px on macOS Overlay clears traffic lights).
 */
export function CollapsedSidebarRail({
  isMacOverlay,
  route,
  inboxBadgeCount,
  totalWorkstreamAttention,
  totalWorkstreamPendingApprovals,
  pendingTakeoverCount,
  wsConnected,
  onlineNodes,
  totalNodes,
  inspectorOpen,
  needsYouDrawerOpen = false,
  onOpenNeedsYouDrawer,
  onExpandSidebar,
  onOpenCmdk,
  onNavigate,
  onToggleInspector,
}: CollapsedSidebarRailProps) {
  return (
    <div
      {...macDragRegionProps(isMacOverlay)}
      style={{
        width: isMacOverlay ? 78 : 44,
        flexShrink: 0,
        height: "100%",
        background: "var(--bg-sidebar)",
        borderRight: "1px solid var(--border-hairline)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "space-between",
        paddingTop: isMacOverlay ? 0 : 10,
        paddingBottom: 10,
        gap: 8,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, width: "100%" }}>
        {isMacOverlay && (
          <div {...macDragRegionProps(isMacOverlay)} style={{ height: 48, width: "100%", flexShrink: 0 }} />
        )}
        <button
          id="sidebar-expand-btn"
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={onExpandSidebar}
          title={`展开侧边栏 (${formatShortcut("B")})`}
          aria-label="展开侧边栏"
        >
          <PanelLeftOpen size={15} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 30, height: 30, padding: 0 }}
          onClick={onOpenCmdk}
          title={`搜索 / 快捷命令 (${formatShortcut("K")})`}
          aria-label="搜索"
        >
          <Search size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "inbox" || Boolean(needsYouDrawerOpen)}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background:
              route.kind === "inbox" || needsYouDrawerOpen ? "var(--bg-active)" : undefined,
            color:
              route.kind === "inbox" || needsYouDrawerOpen ? "var(--accent-primary)" : undefined,
          }}
          onClick={() =>
            resolveSidebarInboxClick({
              routeKind: route.kind,
              onOpenNeedsYouDrawer,
              onNavigate,
            })
          }
          title="待你处理"
          aria-label="待你处理"
        >
          <Inbox size={14} />
          {inboxBadgeCount > 0 && (
            <span
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "var(--status-danger)",
              }}
            />
          )}
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "workstreams" || route.kind === "workstream"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background:
              route.kind === "workstreams" || route.kind === "workstream"
                ? "var(--bg-active)"
                : undefined,
            color:
              route.kind === "workstreams" || route.kind === "workstream"
                ? "var(--accent-primary)"
                : undefined,
          }}
          onClick={() => onNavigate({ kind: "workstreams" })}
          title="需求 / Workstreams"
          aria-label="需求"
        >
          <Layers size={14} />
          {(totalWorkstreamAttention ?? totalWorkstreamPendingApprovals) > 0 && (
            <span
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                width: 6,
                height: 6,
                borderRadius: 999,
                background: "var(--status-warn)",
              }}
            />
          )}
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "browser"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background: route.kind === "browser" ? "var(--bg-active)" : undefined,
            color: route.kind === "browser" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => onNavigate({ kind: "browser" })}
          title="浏览器接管 — 查看远端节点浏览器登录态，或接管 Bot 正在操作的页面完成登录/验证"
          aria-label="浏览器接管"
        >
          <Globe size={14} />
          {pendingTakeoverCount > 0 && (
            <span
              style={{
                position: "absolute",
                top: 1,
                right: 1,
                minWidth: 14,
                height: 14,
                padding: "0 3px",
                borderRadius: 999,
                background: "var(--status-warn)",
                color: "#ffffff",
                fontSize: 9.5,
                fontWeight: 700,
                lineHeight: "14px",
                textAlign: "center",
              }}
            >
              {pendingTakeoverCount > 9 ? "9+" : pendingTakeoverCount}
            </span>
          )}
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "observatory"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: route.kind === "observatory" ? "var(--bg-active)" : undefined,
            color: route.kind === "observatory" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => onNavigate({ kind: "observatory" })}
          title="运行观测"
          aria-label="观测"
        >
          <Activity size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "nodes"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            position: "relative",
            background: route.kind === "nodes" ? "var(--bg-active)" : undefined,
            color: route.kind === "nodes" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => onNavigate({ kind: "nodes" })}
          title={`主机与节点 (${onlineNodes}/${totalNodes} 在线)`}
          aria-label="节点"
        >
          <Server size={14} />
          <span
            className={`status-dot ${wsConnected && onlineNodes > 0 ? "online" : wsConnected ? "warn" : "danger"}`}
            style={{ position: "absolute", top: 4, right: 4, width: 6, height: 6 }}
          />
        </button>
      </div>

      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={inspectorOpen}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: inspectorOpen ? "var(--bg-active)" : undefined,
            color: inspectorOpen ? "var(--accent-primary)" : undefined,
          }}
          onClick={onToggleInspector}
          title={`右侧检查器 (${inspectorShortcutLabel()})`}
          aria-label="切换右侧检查器"
        >
          <PanelRight size={14} />
        </button>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          data-active={route.kind === "settings"}
          style={{
            width: 30,
            height: 30,
            padding: 0,
            background: route.kind === "settings" ? "var(--bg-active)" : undefined,
            color: route.kind === "settings" ? "var(--accent-primary)" : undefined,
          }}
          onClick={() => onNavigate({ kind: "settings" })}
          title={`系统设置 (${formatShortcut(",")})`}
          aria-label="系统设置"
        >
          <Settings size={14} />
        </button>
      </div>
    </div>
  );
}
