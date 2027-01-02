import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  Archive,
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  GitBranch,
  Kanban,
  Layers,
  List,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Workflow,
  X,
} from "lucide-react";
import {
  WORKSTREAM_PHASE_LABELS,
  type BotSummary,
  type PendingApprovalRecord,
  type SessionSummary,
  type WorkstreamPhase,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { macDragRegionProps } from "../../lib/platform.js";
import { formatRelativeTime, stripMarkdownSummary } from "../../lib/rollover-chains.js";
import {
  readSavedWorkstreamListViewMode,
  saveWorkstreamListViewMode,
  type WorkstreamListViewMode,
} from "../../lib/ui-prefs.js";
import "../../styles/views-v2.css";
import {
  consumePendingOpenWorkstreamsRecipes,
  filterWorkstreamList,
  isAutomatedRecipeWorkstream,
  OPEN_WORKSTREAMS_RECIPES_EVENT,
  stripLeadingDuplicateHeading,
  summarizeWorkstreamListMetrics,
  WORKSTREAM_PHASE_ORDER,
  workstreamPhaseBadgeClass,
  type WorkstreamListCardMetrics,
  type WorkstreamListFilterStatus,
} from "./helpers.js";
import { extractWorkstreamAnchors, type ExtractedWorkstreamAnchors } from "./anchor-extractor.js";
import { WorkstreamAnchorChips } from "./WorkstreamAnchorStrip.js";
import { WorkstreamQuickPeekDrawer } from "./WorkstreamQuickPeekDrawer.js";
import { WorkstreamsSlotSwitcher } from "./WorkstreamsSlotSwitcher.js";
import { WorkflowRecipesPanel } from "../../components/WorkflowRecipesPanel.js";
import { getWorkstreamsTabSurfaces, useHubPlugins } from "../../lib/plugin-store.js";
import type { PluginSummaryItem } from "../../lib/api.js";

export { stripLeadingDuplicateHeading } from "./helpers.js";

export interface WorkstreamListViewProps {
  hubUrl?: string;
  workstreams: WorkstreamSummary[];
  sessions?: SessionSummary[];
  bots: BotSummary[];
  pendingApprovals?: PendingApprovalRecord[];
  eventTick?: number;
  workstreamEventTick?: number;
  topBarLeftInset?: number;
  isMacOverlay?: boolean;
  onOpenWorkstream: (workstreamId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
  pluginsOverride?: readonly PluginSummaryItem[];
  onCreateWorkstream?: () => void;
  onNavigateNeedsYou?: () => void;
  onRefresh?: () => void;
}

type OperationalKpiFilter = "all" | "running" | "approvals" | "worktrees";
type MobilePhaseFilter = "all" | WorkstreamPhase;

const PHASE_DOT_CLASS: Record<WorkstreamPhase, string> = {
  planning: "v2-ws-phase-dot--planning",
  in_progress: "v2-ws-phase-dot--in_progress",
  verifying: "v2-ws-phase-dot--verifying",
  ready_to_archive: "v2-ws-phase-dot--ready_to_archive",
};

function resolveWorkstreamPhase(
  ws: WorkstreamSummary,
  overrides: Readonly<Record<string, WorkstreamPhase>>,
): WorkstreamPhase {
  return overrides[ws.id] ?? ws.phase ?? "in_progress";
}

function isDirectOpenModifier(e: React.MouseEvent): boolean {
  return e.metaKey || e.ctrlKey;
}

/**
 * Standalone 「需求总览 & 归档库」 Board & Dense List view (Craft 3.0).
 * Features a 4-KPI operational summary strip, Phase Kanban / Dense List view switcher
 * (persisted in localStorage), mobile phase-pill single-column ergonomics, deterministic
 * anchor extraction, and an in-place Quick Peek Slide-Over / Bottom Sheet Drawer.
 */
export const WorkstreamListView = memo(function WorkstreamListView({
  hubUrl,
  workstreams,
  sessions,
  bots,
  pendingApprovals,
  eventTick,
  workstreamEventTick,
  topBarLeftInset = 0,
  isMacOverlay = false,
  onOpenWorkstream,
  onOpenSession,
  onOpenPluginSurface,
  pluginsOverride,
  onCreateWorkstream,
  onNavigateNeedsYou,
  onRefresh,
}: WorkstreamListViewProps) {
  const [statusFilter, setStatusFilter] = useState<WorkstreamListFilterStatus>("active");
  const [kpiFilter, setKpiFilter] = useState<OperationalKpiFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [includeAutomatedRecipes, setIncludeAutomatedRecipes] = useState(false);
  const [showRecipes, setShowRecipes] = useState(() => consumePendingOpenWorkstreamsRecipes());
  const [viewMode, setViewMode] = useState<WorkstreamListViewMode>(() =>
    readSavedWorkstreamListViewMode(),
  );
  const [mobilePhaseFilter, setMobilePhaseFilter] = useState<MobilePhaseFilter>("all");
  const [collapsedPhases, setCollapsedPhases] = useState<Record<string, boolean>>({});
  const [peekWorkstreamId, setPeekWorkstreamId] = useState<string | null>(null);
  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, WorkstreamPhase>>({});
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(max-width: 768px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(max-width: 768px)");
    const sync = () => setIsMobileViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onOpenRecipes = () => {
      consumePendingOpenWorkstreamsRecipes();
      setShowRecipes(true);
    };
    window.addEventListener(OPEN_WORKSTREAMS_RECIPES_EVENT, onOpenRecipes);
    return () => window.removeEventListener(OPEN_WORKSTREAMS_RECIPES_EVENT, onOpenRecipes);
  }, []);

  // Reconcile optimistic phase overrides once parent workstreams refresh catches up
  useEffect(() => {
    setPhaseOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, WorkstreamPhase> = {};
      for (const id of keys) {
        const ws = workstreams.find((item) => item.id === id);
        if (ws && ws.phase !== prev[id]) {
          next[id] = prev[id]!;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [workstreams]);

  const handleChangeViewMode = useCallback((nextMode: WorkstreamListViewMode) => {
    setViewMode(nextMode);
    saveWorkstreamListViewMode(nextMode);
  }, []);

  const handlePhaseUpdated = useCallback((workstreamId: string, nextPhase: WorkstreamPhase) => {
    setPhaseOverrides((prev) => ({ ...prev, [workstreamId]: nextPhase }));
  }, []);

  const handleClosePeek = useCallback(() => {
    setPeekWorkstreamId(null);
  }, []);

  const handleToggleCollapsePhase = useCallback((phase: WorkstreamPhase) => {
    setCollapsedPhases((prev) => ({ ...prev, [phase]: !prev[phase] }));
  }, []);

  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const pluginStore = useHubPlugins(hubUrl, pluginsOverride);
  const workstreamsTabSurfaces = useMemo(
    () => getWorkstreamsTabSurfaces(pluginStore.plugins),
    [pluginStore.plugins],
  );

  const automatedRecipeCount = useMemo(
    () => workstreams.filter((ws) => isAutomatedRecipeWorkstream(ws)).length,
    [workstreams],
  );

  const visibleScopeWorkstreams = useMemo(
    () =>
      includeAutomatedRecipes
        ? workstreams
        : workstreams.filter((ws) => !isAutomatedRecipeWorkstream(ws)),
    [workstreams, includeAutomatedRecipes],
  );

  const statusCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    for (const ws of visibleScopeWorkstreams) {
      if (ws.status === "archived") archived += 1;
      else active += 1;
    }
    return { active, archived, all: visibleScopeWorkstreams.length };
  }, [visibleScopeWorkstreams]);

  const metricsByWorkstreamId = useMemo(() => {
    const map = new Map<string, WorkstreamListCardMetrics>();
    for (const ws of workstreams) {
      map.set(
        ws.id,
        summarizeWorkstreamListMetrics({
          workstream: ws,
          sessions,
          pendingApprovals,
        }),
      );
    }
    return map;
  }, [workstreams, sessions, pendingApprovals]);

  const anchorsByWorkstreamId = useMemo(() => {
    const now = Date.now();
    const map = new Map<string, ExtractedWorkstreamAnchors>();
    for (const ws of workstreams) {
      map.set(ws.id, extractWorkstreamAnchors(ws, now));
    }
    return map;
  }, [workstreams]);

  const kpiSummary = useMemo(() => {
    let runningSessions = 0;
    let pendingL2Approvals = 0;
    let activeWorktrees = 0;
    for (const ws of visibleScopeWorkstreams) {
      const m = metricsByWorkstreamId.get(ws.id);
      if (m) {
        runningSessions += m.runningCount;
        pendingL2Approvals += m.pendingApprovalCount;
      }
      if (ws.status === "active") {
        activeWorktrees += ws.activeWorktreeCount;
      }
    }
    return {
      activeWorkstreams: statusCounts.active,
      runningSessions,
      pendingL2Approvals,
      activeWorktrees,
    };
  }, [visibleScopeWorkstreams, metricsByWorkstreamId, statusCounts.active]);

  const baseFilteredWorkstreams = useMemo(
    () =>
      filterWorkstreamList({
        workstreams,
        statusFilter,
        query: searchQuery,
        botById,
        includeAutomatedRecipes,
      }),
    [workstreams, statusFilter, searchQuery, botById, includeAutomatedRecipes],
  );

  const filteredWorkstreams = useMemo(() => {
    if (kpiFilter === "all") return baseFilteredWorkstreams;
    return baseFilteredWorkstreams.filter((ws) => {
      const m = metricsByWorkstreamId.get(ws.id);
      if (kpiFilter === "running") return (m?.runningCount ?? 0) > 0;
      if (kpiFilter === "approvals") return (m?.pendingApprovalCount ?? 0) > 0;
      if (kpiFilter === "worktrees") return ws.activeWorktreeCount > 0;
      return true;
    });
  }, [baseFilteredWorkstreams, kpiFilter, metricsByWorkstreamId]);

  const groupedByPhase = useMemo(() => {
    const groups: Record<WorkstreamPhase, WorkstreamSummary[]> = {
      planning: [],
      in_progress: [],
      verifying: [],
      ready_to_archive: [],
    };
    for (const ws of filteredWorkstreams) {
      const phase = resolveWorkstreamPhase(ws, phaseOverrides);
      const bucket = groups[phase];
      if (bucket) {
        bucket.push(ws);
      } else {
        groups.in_progress.push(ws);
      }
    }
    return groups;
  }, [filteredWorkstreams, phaseOverrides]);

  const mobileFilteredWorkstreams = useMemo(() => {
    if (mobilePhaseFilter === "all") return filteredWorkstreams;
    return groupedByPhase[mobilePhaseFilter] ?? [];
  }, [mobilePhaseFilter, filteredWorkstreams, groupedByPhase]);

  const peekWorkstream = useMemo(() => {
    if (!peekWorkstreamId) return null;
    const found = workstreams.find((w) => w.id === peekWorkstreamId) ?? null;
    if (!found) return null;
    const override = phaseOverrides[found.id];
    return override ? { ...found, phase: override } : found;
  }, [peekWorkstreamId, workstreams, phaseOverrides]);

  const handleCardActivate = useCallback(
    (wsId: string, e: React.MouseEvent) => {
      if (isDirectOpenModifier(e)) {
        onOpenWorkstream(wsId);
        return;
      }
      setPeekWorkstreamId(wsId);
    },
    [onOpenWorkstream],
  );

  const renderWorkstreamCard = (ws: WorkstreamSummary) => {
    const isArchived = ws.status === "archived";
    const phase = resolveWorkstreamPhase(ws, phaseOverrides);
    const coordinator = ws.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;
    const metrics = metricsByWorkstreamId.get(ws.id) ?? {
      logicalSessionCount: ws.totalSessionCount,
      activeLogicalCount: ws.activeSessionCount,
      runningCount: 0,
      pendingApprovalCount: 0,
    };
    const anchors = anchorsByWorkstreamId.get(ws.id) ?? extractWorkstreamAnchors(ws);
    const rawSummary =
      isArchived && ws.closureSummary?.trim() ? ws.closureSummary : ws.briefMd;
    const cleanedSummary = stripLeadingDuplicateHeading(rawSummary || "", ws.title);
    const snippet = stripMarkdownSummary(cleanedSummary, 130);
    const accentState =
      metrics.pendingApprovalCount > 0
        ? "warn"
        : metrics.runningCount > 0
          ? "running"
          : "default";

    return (
      <article
        key={ws.id}
        className="v2-ws-card"
        data-testid={`workstream-card-${ws.id}`}
        data-accent={accentState}
        data-archived={isArchived ? "true" : "false"}
        data-selected={peekWorkstreamId === ws.id ? "true" : "false"}
        onClick={(e) => handleCardActivate(ws.id, e)}
      >
        {/* Header: Title + Direct Full Workspace Jump */}
        <div className="v2-ws-card-head">
          <button
            type="button"
            className="v2-ws-card-title-btn"
            onClick={(e) => {
              e.stopPropagation();
              handleCardActivate(ws.id, e);
            }}
          >
            {isArchived ? (
              <Archive size={13.5} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            ) : (
              <Layers size={13.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
            )}
            <strong className="v2-ws-card-title" title={ws.title}>
              {ws.title}
            </strong>
          </button>

          <button
            type="button"
            className="v2-ws-card-jump-btn"
            data-testid={`workstream-open-full-${ws.id}`}
            title="直接进入完整工作区 (或 Cmd/Ctrl+点击卡片)"
            aria-label={`进入 ${ws.title} 完整工作区`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenWorkstream(ws.id);
            }}
          >
            <ArrowUpRight size={13} />
          </button>
        </div>

        {/* Extracted Version / Ticket / Link Anchors */}
        {anchors.hasAnyAnchor && (
          <WorkstreamAnchorChips
            anchors={anchors}
            maxVersions={2}
            maxTickets={2}
            maxLinks={1}
            compact
            interactive={false}
          />
        )}

        {/* Coordinator + Live Running + L2 Approval Pills */}
        {(coordinator ||
          metrics.runningCount > 0 ||
          metrics.pendingApprovalCount > 0 ||
          isArchived) && (
          <div className="v2-ws-card-pills">
            {isArchived && <span className="ui-badge">已归档</span>}
            {coordinator && (
              <span className="ui-badge ui-badge-accent">
                <Bot size={10} />
                <span>{coordinator.name}</span>
              </span>
            )}
            {metrics.runningCount > 0 && (
              <span
                className="ui-badge ui-badge-accent"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                <span className="status-dot running" />
                <span>{metrics.runningCount} 运行中</span>
              </span>
            )}
            {metrics.pendingApprovalCount > 0 && (
              <button
                type="button"
                className="ui-badge ui-badge-warn"
                style={{ border: "none", cursor: "pointer", fontVariantNumeric: "tabular-nums" }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onNavigateNeedsYou) {
                    onNavigateNeedsYou();
                  } else {
                    onOpenWorkstream(ws.id);
                  }
                }}
              >
                <ShieldAlert size={10} />
                <span>待审批 ({metrics.pendingApprovalCount})</span>
              </button>
            )}
          </div>
        )}

        {/* Brief / Closure Summary Snippet */}
        <div className={`v2-ws-card-snippet${snippet ? "" : " v2-ws-card-snippet--empty"}`}>
          {snippet || (isArchived ? "暂无结项摘要" : "暂无共享背景说明")}
        </div>

        {/* Metrics Footer */}
        <div className="v2-ws-card-footer">
          <div className="v2-ws-card-metrics">
            <span
              className="v2-ws-card-metric"
              title="逻辑任务会话数（活跃 / 总计）"
            >
              {metrics.runningCount > 0 ? (
                <span className="status-dot running" />
              ) : (
                <MessageSquare size={11.5} />
              )}
              <span>
                {metrics.activeLogicalCount}/{metrics.logicalSessionCount}
              </span>
            </span>
            <span className="v2-ws-card-metric" title="按需文档数">
              <FileText size={11.5} />
              <span>{ws.docCount}</span>
            </span>
            <span className="v2-ws-card-metric" title="活跃 Worktrees 数">
              <GitBranch size={11.5} />
              <span>{ws.activeWorktreeCount}</span>
            </span>
          </div>

          <span
            className={`v2-ws-card-time${!isArchived && anchors.isStale ? " v2-ws-card-time--stale" : ""}`}
            title={
              anchors.stayDays > 0
                ? `距上次更新已 ${anchors.stayDays} 天`
                : `更新于 ${formatRelativeTime(ws.updatedAt)}`
            }
          >
            {isArchived && ws.archivedAt
              ? formatRelativeTime(ws.archivedAt)
              : !isArchived && anchors.isStale
                ? `${anchors.stayDays}天前`
                : formatRelativeTime(ws.updatedAt)}
          </span>
        </div>

        {/* Mobile phase badge hint when viewing "All" in single-column mobile list */}
        {isMobileViewport && mobilePhaseFilter === "all" && !isArchived && (
          <div className="v2-ws-card-mobile-phase">
            <span className={`ui-badge ${workstreamPhaseBadgeClass(phase)}`}>
              {WORKSTREAM_PHASE_LABELS[phase]}
            </span>
          </div>
        )}
      </article>
    );
  };

  const renderDenseRow = (ws: WorkstreamSummary) => {
    const isArchived = ws.status === "archived";
    const coordinator = ws.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;
    const metrics = metricsByWorkstreamId.get(ws.id) ?? {
      logicalSessionCount: ws.totalSessionCount,
      activeLogicalCount: ws.activeSessionCount,
      runningCount: 0,
      pendingApprovalCount: 0,
    };
    const anchors = anchorsByWorkstreamId.get(ws.id) ?? extractWorkstreamAnchors(ws);
    const accentState =
      metrics.pendingApprovalCount > 0
        ? "warn"
        : metrics.runningCount > 0
          ? "running"
          : "default";

    return (
      <div
        key={ws.id}
        role="button"
        tabIndex={0}
        className="v2-ws-dense-row"
        data-testid={`workstream-row-${ws.id}`}
        data-accent={accentState}
        data-archived={isArchived ? "true" : "false"}
        data-selected={peekWorkstreamId === ws.id ? "true" : "false"}
        onClick={(e) => handleCardActivate(ws.id, e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setPeekWorkstreamId(ws.id);
          }
        }}
      >
        {/* Title & Archived Pill */}
        <div className="v2-ws-dense-col-title">
          {isArchived ? (
            <Archive size={13.5} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Layers size={13.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          )}
          <span className="v2-ws-dense-title" title={ws.title}>
            {ws.title}
          </span>
          {isArchived && <span className="ui-badge">已归档</span>}
          {metrics.pendingApprovalCount > 0 && (
            <button
              type="button"
              className="ui-badge ui-badge-warn"
              style={{ border: "none", cursor: "pointer", flexShrink: 0 }}
              onClick={(e) => {
                e.stopPropagation();
                if (onNavigateNeedsYou) onNavigateNeedsYou();
                else onOpenWorkstream(ws.id);
              }}
            >
              <ShieldAlert size={10} />
              <span>L2 ({metrics.pendingApprovalCount})</span>
            </button>
          )}
        </div>

        {/* Extracted Anchor Chips */}
        <div className="v2-ws-dense-col-anchors">
          {anchors.hasAnyAnchor ? (
            <WorkstreamAnchorChips
              anchors={anchors}
              maxVersions={1}
              maxTickets={1}
              maxLinks={1}
              compact
              interactive={false}
            />
          ) : (
            <span className="v2-ws-dense-muted">—</span>
          )}
        </div>

        {/* Coordinator + Running Pulse */}
        <div className="v2-ws-dense-col-coord">
          {metrics.runningCount > 0 && (
            <span
              className="status-dot running"
              title={`${metrics.runningCount} 个会话运行中`}
              style={{ flexShrink: 0 }}
            />
          )}
          {coordinator ? (
            <span className="v2-ws-dense-coord-name" title={`负责人 · ${coordinator.name}`}>
              <Bot size={11.5} style={{ flexShrink: 0 }} />
              <span>{coordinator.name}</span>
            </span>
          ) : (
            <span className="v2-ws-dense-muted">未指派</span>
          )}
        </div>

        {/* Compact Counts: Sessions / Worktrees / Docs */}
        <div className="v2-ws-dense-col-metrics">
          <span className="v2-ws-card-metric" title="逻辑会话数（活跃 / 总计）">
            <MessageSquare size={11.5} />
            <span>
              {metrics.activeLogicalCount}/{metrics.logicalSessionCount}
            </span>
          </span>
          <span className="v2-ws-card-metric" title="活跃 Worktrees">
            <GitBranch size={11.5} />
            <span>{ws.activeWorktreeCount}</span>
          </span>
          <span className="v2-ws-card-metric" title="按需文档数">
            <FileText size={11.5} />
            <span>{ws.docCount}</span>
          </span>
        </div>

        {/* Relative Time + Jump Action */}
        <div className="v2-ws-dense-col-time">
          <span
            className={`v2-ws-card-time${!isArchived && anchors.isStale ? " v2-ws-card-time--stale" : ""}`}
          >
            {isArchived && ws.archivedAt
              ? formatRelativeTime(ws.archivedAt)
              : formatRelativeTime(ws.updatedAt)}
          </span>
          <button
            type="button"
            className="v2-ws-card-jump-btn"
            data-testid={`workstream-open-full-${ws.id}`}
            title="直接进入完整工作区"
            aria-label={`进入 ${ws.title} 完整工作区`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenWorkstream(ws.id);
            }}
          >
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0, position: "relative" }}>
      {/* Unified 48px .nous-topbar (macOS-only drag region) */}
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 16px 0 ${Math.max(16, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block">
          <Layers size={16} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: 15, fontWeight: 650 }}
          >
            需求总览 & 归档库
          </h1>
          <span
            className="ui-badge nous-topbar-secondary-badge"
            style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}
          >
            进行中 {statusCounts.active} · 已归档 {statusCounts.archived}
          </span>
          {kpiSummary.pendingL2Approvals > 0 && (
            <button
              type="button"
              className="ui-badge ui-badge-warn nous-topbar-secondary-badge"
              style={{ border: "none", cursor: "pointer", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}
              onClick={() => {
                if (onNavigateNeedsYou) {
                  onNavigateNeedsYou();
                } else {
                  const awaiting = workstreams.find(
                    (ws) => (metricsByWorkstreamId.get(ws.id)?.pendingApprovalCount ?? 0) > 0,
                  );
                  if (awaiting) onOpenWorkstream(awaiting.id);
                }
              }}
            >
              <ShieldAlert size={11} />
              <span>待你审批 ({kpiSummary.pendingL2Approvals})</span>
            </button>
          )}
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {hubUrl && (
            <button
              type="button"
              data-testid="workstream-list-recipes-btn"
              className={`ui-btn ui-btn-sm ${showRecipes ? "ui-btn-selected" : ""}`}
              onClick={() => setShowRecipes((v) => !v)}
              title="自动化配方 (Recipes)"
              aria-label="自动化配方 (Recipes)"
            >
              <Workflow size={13} />
              <span className="nous-topbar-btn-label">自动化配方 (Recipes)</span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-sm"
              onClick={onRefresh}
              title="刷新需求列表"
              aria-label="刷新需求列表"
            >
              <RefreshCw size={13} />
              <span className="nous-topbar-btn-label">刷新</span>
            </button>
          )}
          {onCreateWorkstream && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              onClick={onCreateWorkstream}
              title="新建需求"
              aria-label="新建需求"
            >
              <Plus size={14} />
              <span className="nous-topbar-btn-label">新建需求</span>
            </button>
          )}
        </div>
      </header>

      {/* Workstreams Slot Switcher (Native Board / Recipes / Discovered workstreams.tab Plugin Canvases) */}
      {workstreamsTabSurfaces.length > 0 && onOpenPluginSurface && (
        <WorkstreamsSlotSwitcher
          activeView={showRecipes ? "recipes" : "native"}
          surfaces={workstreamsTabSurfaces}
          onSelectNative={() => setShowRecipes(false)}
          onSelectRecipes={hubUrl ? () => setShowRecipes(true) : undefined}
          onSelectPluginSurface={(pid, sid) => onOpenPluginSurface(pid, sid, "workstreams.tab")}
        />
      )}

      {/* Mobile-only compact meta strip for secondary counts & pending approvals (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className="ui-badge" style={{ fontVariantNumeric: "tabular-nums" }}>
          进行中 {statusCounts.active} · 已归档 {statusCounts.archived}
        </span>
        {kpiSummary.pendingL2Approvals > 0 && (
          <button
            type="button"
            className="ui-badge ui-badge-warn"
            style={{ border: "none", cursor: "pointer", fontVariantNumeric: "tabular-nums" }}
            onClick={() => {
              if (onNavigateNeedsYou) {
                onNavigateNeedsYou();
              } else {
                const awaiting = workstreams.find(
                  (ws) => (metricsByWorkstreamId.get(ws.id)?.pendingApprovalCount ?? 0) > 0,
                );
                if (awaiting) onOpenWorkstream(awaiting.id);
              }
            }}
          >
            <ShieldAlert size={11} />
            <span>待你审批 ({kpiSummary.pendingL2Approvals})</span>
          </button>
        )}
      </div>

      {/* Body */}
      <div className="v2-ws-board-scroll">
        {showRecipes && hubUrl ? (
          <WorkflowRecipesPanel
            hubUrl={hubUrl}
            bots={bots}
            eventTick={eventTick}
            workstreamEventTick={workstreamEventTick}
            onOpenSession={onOpenSession}
            onOpenWorkstream={(wid) => {
              setShowRecipes(false);
              onOpenWorkstream(wid);
            }}
            onRefreshWorkstreams={onRefresh}
          />
        ) : (
          <div className="v2-ws-list-container" data-testid="workstream-list-container">
            {/* 1. Top Operational Summary Strip (4 compact clickable KPI cards) */}
            <section
              className="v2-ws-kpi-strip"
              data-testid="workstream-kpi-strip"
              aria-label="需求运营概览指标"
            >
              <button
                type="button"
                className="v2-ws-kpi-card"
                data-testid="workstream-kpi-active"
                data-active={kpiFilter === "all" && statusFilter === "active" ? "true" : "false"}
                onClick={() => {
                  setKpiFilter("all");
                  setStatusFilter("active");
                }}
              >
                <div className="v2-ws-kpi-head">
                  <span className="v2-ws-kpi-label">活跃需求</span>
                  <Layers size={13} color="var(--accent-primary)" />
                </div>
                <div className="v2-ws-kpi-value">{kpiSummary.activeWorkstreams}</div>
                <div className="v2-ws-kpi-sub">已归档 {statusCounts.archived}</div>
              </button>

              <button
                type="button"
                className="v2-ws-kpi-card"
                data-testid="workstream-kpi-running"
                data-active={kpiFilter === "running" ? "true" : "false"}
                data-pulse={kpiSummary.runningSessions > 0 ? "true" : "false"}
                onClick={() => {
                  setKpiFilter((prev) => (prev === "running" ? "all" : "running"));
                  if (statusFilter === "archived") setStatusFilter("active");
                }}
              >
                <div className="v2-ws-kpi-head">
                  <span className="v2-ws-kpi-label">运行中会话</span>
                  {kpiSummary.runningSessions > 0 ? (
                    <span className="status-dot running" />
                  ) : (
                    <Activity size={13} color="var(--text-muted)" />
                  )}
                </div>
                <div className="v2-ws-kpi-value">{kpiSummary.runningSessions}</div>
                <div className="v2-ws-kpi-sub">
                  {kpiFilter === "running" ? "已筛选运行中" : "点击筛选活跃推进"}
                </div>
              </button>

              <button
                type="button"
                className="v2-ws-kpi-card"
                data-testid="workstream-kpi-approvals"
                data-active={kpiFilter === "approvals" ? "true" : "false"}
                data-alert={kpiSummary.pendingL2Approvals > 0 ? "true" : "false"}
                onClick={() => {
                  if (kpiSummary.pendingL2Approvals > 0 && kpiFilter === "approvals" && onNavigateNeedsYou) {
                    onNavigateNeedsYou();
                    return;
                  }
                  setKpiFilter((prev) => (prev === "approvals" ? "all" : "approvals"));
                  if (statusFilter === "archived") setStatusFilter("all");
                }}
              >
                <div className="v2-ws-kpi-head">
                  <span className="v2-ws-kpi-label">待审批 L2</span>
                  <ShieldAlert
                    size={13}
                    color={
                      kpiSummary.pendingL2Approvals > 0
                        ? "var(--status-warn)"
                        : "var(--text-muted)"
                    }
                  />
                </div>
                <div className="v2-ws-kpi-value">{kpiSummary.pendingL2Approvals}</div>
                <div className="v2-ws-kpi-sub">
                  {kpiSummary.pendingL2Approvals > 0
                    ? kpiFilter === "approvals" && onNavigateNeedsYou
                      ? "再次点击跳转收件箱"
                      : "点击筛选待审批需求"
                    : "当前无阻塞审批"}
                </div>
              </button>

              <button
                type="button"
                className="v2-ws-kpi-card"
                data-testid="workstream-kpi-worktrees"
                data-active={kpiFilter === "worktrees" ? "true" : "false"}
                onClick={() => {
                  setKpiFilter((prev) => (prev === "worktrees" ? "all" : "worktrees"));
                  if (statusFilter === "archived") setStatusFilter("active");
                }}
              >
                <div className="v2-ws-kpi-head">
                  <span className="v2-ws-kpi-label">活跃 Worktrees</span>
                  <GitBranch size={13} color="var(--accent-teal)" />
                </div>
                <div className="v2-ws-kpi-value">{kpiSummary.activeWorktrees}</div>
                <div className="v2-ws-kpi-sub">
                  {kpiFilter === "worktrees" ? "已筛选含 Worktree" : "跨仓隔离工作区"}
                </div>
              </button>
            </section>

            {/* 2. Filter Toolbar + View Mode Switcher + Search */}
            <div className="v2-ws-toolbar">
              <div className="v2-ws-toolbar-left">
                <div className="nous-segmented" role="tablist" aria-label="按需求状态筛选">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "active"}
                    className="nous-segmented-item"
                    data-active={statusFilter === "active"}
                    onClick={() => setStatusFilter("active")}
                  >
                    进行中 ({statusCounts.active})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "archived"}
                    className="nous-segmented-item"
                    data-active={statusFilter === "archived"}
                    onClick={() => setStatusFilter("archived")}
                  >
                    已归档 ({statusCounts.archived})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === "all"}
                    className="nous-segmented-item"
                    data-active={statusFilter === "all"}
                    onClick={() => setStatusFilter("all")}
                  >
                    全部 ({statusCounts.all})
                  </button>
                </div>

                {automatedRecipeCount > 0 && (
                  <button
                    type="button"
                    data-testid="workstream-toggle-auto-recipes"
                    aria-pressed={includeAutomatedRecipes}
                    className={`ui-btn ui-btn-xs ${includeAutomatedRecipes ? "ui-btn-selected" : "ui-btn-ghost"}`}
                    style={{ height: 28, padding: "0 9px", borderRadius: 999 }}
                    onClick={() => setIncludeAutomatedRecipes((v) => !v)}
                    title="显示或隐藏自动化配方 (Recipe) 自动生成的追踪记录"
                  >
                    <Workflow size={11.5} />
                    <span>
                      {includeAutomatedRecipes
                        ? `已含自动化记录 (${automatedRecipeCount})`
                        : `自动化记录 (${automatedRecipeCount})`}
                    </span>
                  </button>
                )}

                {kpiFilter !== "all" && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-selected ui-btn-xs"
                    data-testid="workstream-clear-kpi-filter"
                    style={{ height: 28, padding: "0 9px", borderRadius: 999 }}
                    onClick={() => setKpiFilter("all")}
                  >
                    <span>
                      {kpiFilter === "running"
                        ? "筛选：运行中"
                        : kpiFilter === "approvals"
                          ? "筛选：待审批 L2"
                          : "筛选：含 Worktrees"}
                    </span>
                    <X size={11.5} />
                  </button>
                )}
              </div>

              <div className="v2-ws-toolbar-right">
                {/* Desktop View Mode Switcher (Kanban / Dense List, persisted in localStorage) */}
                <div
                  className="nous-segmented v2-ws-view-switcher"
                  data-testid="workstream-view-switcher"
                  role="tablist"
                  aria-label="切换需求视图模式"
                >
                  <button
                    type="button"
                    role="tab"
                    data-testid="workstream-view-kanban-btn"
                    aria-selected={viewMode === "kanban"}
                    className="nous-segmented-item"
                    data-active={viewMode === "kanban"}
                    onClick={() => handleChangeViewMode("kanban")}
                    title="阶段看板视图 (Phase Kanban)"
                  >
                    <Kanban size={12.5} />
                    <span>看板</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    data-testid="workstream-view-list-btn"
                    aria-selected={viewMode === "list"}
                    className="nous-segmented-item"
                    data-active={viewMode === "list"}
                    onClick={() => handleChangeViewMode("list")}
                    title="高密度分组列表视图 (Dense List)"
                  >
                    <List size={12.5} />
                    <span>列表</span>
                  </button>
                </div>

                {/* Search Input */}
                <div className="v2-ws-search-wrap">
                  <Search size={14} className="v2-ws-search-icon" />
                  <input
                    type="search"
                    className="ui-input"
                    aria-label="搜索需求"
                    placeholder="搜索需求标题、标签、背景、结项摘要或负责人 Bot..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    style={{ paddingLeft: 30, paddingRight: searchQuery ? 28 : 10 }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="清空搜索词"
                      className="v2-ws-search-clear"
                      onClick={() => setSearchQuery("")}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* 3. Mobile-Only Horizontal Phase Filter Pills (<= 768px) */}
            {filteredWorkstreams.length > 0 && (
              <div
                className="v2-ws-mobile-phase-pills"
                data-testid="workstream-mobile-phase-pills"
                role="tablist"
                aria-label="按阶段筛选需求"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobilePhaseFilter === "all"}
                  data-testid="workstream-mobile-phase-all"
                  className={`v2-ws-mobile-phase-pill${mobilePhaseFilter === "all" ? " is-active" : ""}`}
                  onClick={() => setMobilePhaseFilter("all")}
                >
                  <span>全部</span>
                  <span className="v2-ws-mobile-phase-count">{filteredWorkstreams.length}</span>
                </button>
                {WORKSTREAM_PHASE_ORDER.map((phase) => (
                  <button
                    key={phase}
                    type="button"
                    role="tab"
                    aria-selected={mobilePhaseFilter === phase}
                    data-testid={`workstream-mobile-phase-${phase}`}
                    className={`v2-ws-mobile-phase-pill${mobilePhaseFilter === phase ? " is-active" : ""}`}
                    onClick={() => setMobilePhaseFilter(phase)}
                  >
                    <span className={`v2-ws-phase-dot ${PHASE_DOT_CLASS[phase]}`} />
                    <span>{WORKSTREAM_PHASE_LABELS[phase]}</span>
                    <span className="v2-ws-mobile-phase-count">
                      {(groupedByPhase[phase] ?? []).length}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* 4. Empty States or Board / Dense List / Mobile Single-Column Feed */}
            {workstreams.length === 0 ? (
              <div className="v2-ws-empty-state">
                <Layers size={28} color="var(--text-muted)" />
                <div className="v2-ws-empty-title">还没有需求工作流</div>
                <div className="v2-ws-empty-desc">
                  创建一个需求容器，将跨端多 Bot 会话、共享背景约束、按需文档与跨仓 Worktrees 收敛管理，上线后整包结项归档。
                </div>
                {onCreateWorkstream && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    style={{ marginTop: 4 }}
                    onClick={onCreateWorkstream}
                  >
                    <Plus size={14} />
                    <span>新建第一个需求</span>
                  </button>
                )}
              </div>
            ) : filteredWorkstreams.length === 0 ? (
              <div className="v2-ws-empty-state">
                <div className="v2-ws-empty-title">当前筛选条件下暂无匹配的需求</div>
                <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap", justifyContent: "center" }}>
                  {kpiFilter !== "all" && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => setKpiFilter("all")}
                    >
                      重置状态指标筛选
                    </button>
                  )}
                  {searchQuery && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => setSearchQuery("")}
                    >
                      清空搜索词
                    </button>
                  )}
                  {statusFilter !== "all" && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => setStatusFilter("all")}
                    >
                      查看全部需求 ({statusCounts.all})
                    </button>
                  )}
                </div>
              </div>
            ) : isMobileViewport ? (
              /* Mobile (<= 768px): Single-Column Touch-Friendly Card List */
              <div
                className="v2-ws-mobile-card-list"
                data-testid="workstream-mobile-card-list"
              >
                {mobileFilteredWorkstreams.length === 0 ? (
                  <div className="v2-ws-empty-state">
                    <div className="v2-ws-empty-title">该阶段暂无需求</div>
                    <button
                      type="button"
                      className="ui-btn ui-btn-sm"
                      onClick={() => setMobilePhaseFilter("all")}
                    >
                      查看全部阶段 ({filteredWorkstreams.length})
                    </button>
                  </div>
                ) : (
                  mobileFilteredWorkstreams.map((ws) => renderWorkstreamCard(ws))
                )}
              </div>
            ) : viewMode === "list" ? (
              /* Desktop Dense List: Linear-style high-density grouped by phase */
              <div
                className="v2-ws-dense-list"
                data-testid="workstream-dense-list"
              >
                <div className="v2-ws-dense-header" aria-hidden="true">
                  <span>需求标题</span>
                  <span>锚点 / 链接</span>
                  <span>负责人</span>
                  <span>会话 / WT / 文档</span>
                  <span style={{ textAlign: "right" }}>更新</span>
                </div>
                {WORKSTREAM_PHASE_ORDER.map((phase) => {
                  const items = groupedByPhase[phase] ?? [];
                  const isCollapsed = Boolean(collapsedPhases[phase]);
                  return (
                    <section
                      key={phase}
                      className="v2-ws-dense-group"
                      data-testid={`workstream-list-group-${phase}`}
                    >
                      <button
                        type="button"
                        className="v2-ws-dense-group-header"
                        aria-expanded={!isCollapsed}
                        onClick={() => handleToggleCollapsePhase(phase)}
                      >
                        <div className="v2-ws-dense-group-title">
                          {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                          <span className={`v2-ws-phase-dot ${PHASE_DOT_CLASS[phase]}`} />
                          <span>{WORKSTREAM_PHASE_LABELS[phase]}</span>
                          <span className="v2-ws-phase-count">{items.length}</span>
                        </div>
                      </button>

                      {!isCollapsed &&
                        (items.length === 0 ? (
                          <div className="v2-ws-dense-empty-row">暂无此阶段需求</div>
                        ) : (
                          <div className="v2-ws-dense-rows">
                            {items.map((ws) => renderDenseRow(ws))}
                          </div>
                        ))}
                    </section>
                  );
                })}
              </div>
            ) : (
              /* Desktop Default: 4-Column Phase Kanban Board */
              <div
                className="v2-ws-kanban-board"
                data-testid="workstream-card-grid"
                data-view-mode="kanban"
              >
                {WORKSTREAM_PHASE_ORDER.map((phase) => {
                  const items = groupedByPhase[phase] ?? [];
                  return (
                    <section
                      key={phase}
                      className="v2-ws-kanban-col"
                      data-testid={`workstream-kanban-col-${phase}`}
                      data-phase={phase}
                    >
                      <header className="v2-ws-kanban-col-header">
                        <div className="v2-ws-kanban-col-title">
                          <span className={`v2-ws-phase-dot ${PHASE_DOT_CLASS[phase]}`} />
                          <span>{WORKSTREAM_PHASE_LABELS[phase]}</span>
                        </div>
                        <span className="v2-ws-phase-count">{items.length}</span>
                      </header>
                      <div className="v2-ws-kanban-col-body">
                        {items.length === 0 ? (
                          <div className="v2-ws-kanban-col-empty">
                            <Clock size={12} style={{ opacity: 0.6 }} />
                            <span>暂无需求</span>
                          </div>
                        ) : (
                          items.map((ws) => renderWorkstreamCard(ws))
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Non-Disruptive In-Place Quick Peek Slide-Over / Mobile Bottom Sheet */}
      <WorkstreamQuickPeekDrawer
        hubUrl={hubUrl}
        workstream={peekWorkstream}
        sessions={sessions}
        bots={bots}
        pendingApprovals={pendingApprovals}
        metrics={peekWorkstream ? metricsByWorkstreamId.get(peekWorkstream.id) : undefined}
        onClose={handleClosePeek}
        onOpenWorkstream={onOpenWorkstream}
        onOpenSession={onOpenSession}
        onNavigateNeedsYou={onNavigateNeedsYou}
        onRefresh={onRefresh}
        onPhaseUpdated={handlePhaseUpdated}
      />
    </div>
  );
});
