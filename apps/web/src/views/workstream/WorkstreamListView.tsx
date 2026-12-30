import { memo, useEffect, useMemo, useState } from "react";
import {
  Archive,
  Bot,
  FileText,
  GitBranch,
  Layers,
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
import "../../styles/views-v2.css";
import {
  consumePendingOpenWorkstreamsRecipes,
  filterWorkstreamList,
  isAutomatedRecipeWorkstream,
  OPEN_WORKSTREAMS_RECIPES_EVENT,
  summarizeWorkstreamListMetrics,
  workstreamPhaseBadgeClass,
  type WorkstreamListFilterStatus,
} from "./helpers.js";
import { WorkflowRecipesPanel } from "../../components/WorkflowRecipesPanel.js";

/**
 * Strips leading Markdown heading lines (`# Title`, `## Subtitle`) from brief preview excerpts
 * when they duplicate the card title (or are an H1 title heading followed by body text),
 * so Workstream card subtitles display meaningful summary content rather than repeating the title.
 */
export function stripLeadingDuplicateHeading(md: string, title: string): string {
  if (!md) return "";
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const norm = (s: string) =>
    s
      .replace(/^#+\s*/, "")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const normTitle = norm(title);

  let idx = 0;
  while (idx < lines.length && lines[idx]!.trim() === "") {
    idx += 1;
  }
  while (idx < lines.length) {
    const trimmed = lines[idx]!.trim();
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (!headingMatch) break;
    const level = headingMatch[1]!.length;
    const headingNorm = norm(headingMatch[2]!);
    const hasFollowingBody = lines.slice(idx + 1).some((l) => l.trim().length > 0);
    const isDuplicate =
      normTitle.length > 0 &&
      (headingNorm === normTitle ||
        headingNorm.includes(normTitle) ||
        normTitle.includes(headingNorm));
    if (hasFollowingBody && (isDuplicate || level === 1)) {
      idx += 1;
      while (idx < lines.length && lines[idx]!.trim() === "") {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return lines.slice(idx).join("\n");
}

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
  onCreateWorkstream?: () => void;
  onNavigateNeedsYou?: () => void;
  onRefresh?: () => void;
}

/**
 * Standalone 「需求总览 & 归档库」 view (PR-B-2 & PR-C-1).
 * Supports Active / Archived / All filtering, full-field keyword search, rollover-folded
 * logical session metrics, and pending L2 approval jump badges.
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
  onCreateWorkstream,
  onNavigateNeedsYou,
  onRefresh,
}: WorkstreamListViewProps) {
  const [statusFilter, setStatusFilter] = useState<WorkstreamListFilterStatus>("active");
  const [searchQuery, setSearchQuery] = useState("");
  const [includeAutomatedRecipes, setIncludeAutomatedRecipes] = useState(false);
  const [showRecipes, setShowRecipes] = useState(() => consumePendingOpenWorkstreamsRecipes());

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onOpenRecipes = () => {
      consumePendingOpenWorkstreamsRecipes();
      setShowRecipes(true);
    };
    window.addEventListener(OPEN_WORKSTREAMS_RECIPES_EVENT, onOpenRecipes);
    return () => window.removeEventListener(OPEN_WORKSTREAMS_RECIPES_EVENT, onOpenRecipes);
  }, []);

  const dragProps = macDragRegionProps(Boolean(isMacOverlay));
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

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
    const map = new Map<string, ReturnType<typeof summarizeWorkstreamListMetrics>>();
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

  const totalPendingApprovals = useMemo(() => {
    let total = 0;
    for (const m of metricsByWorkstreamId.values()) {
      total += m.pendingApprovalCount;
    }
    return total;
  }, [metricsByWorkstreamId]);

  const filteredWorkstreams = useMemo(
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

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minWidth: 0 }}>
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
          {totalPendingApprovals > 0 && (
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
              <span>待你审批 ({totalPendingApprovals})</span>
            </button>
          )}
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div className="nous-topbar-actions">
          {hubUrl && (
            <button
              type="button"
              data-testid="workstream-list-recipes-btn"
              className={`ui-btn ui-btn-sm ${showRecipes ? "ui-btn-primary" : ""}`}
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

      {/* Mobile-only compact meta strip for secondary counts & pending approvals (<= 640px) */}
      <div className="nous-mobile-meta-strip">
        <span className="ui-badge" style={{ fontVariantNumeric: "tabular-nums" }}>
          进行中 {statusCounts.active} · 已归档 {statusCounts.archived}
        </span>
        {totalPendingApprovals > 0 && (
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
            <span>待你审批 ({totalPendingApprovals})</span>
          </button>
        )}
      </div>

      {/* Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 20px 28px" }}>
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
          {/* Filter Segmented Control + Search Bar */}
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
            </div>

            <div style={{ position: "relative", flex: "1 1 240px", maxWidth: 380 }}>
              <Search
                size={14}
                style={{
                  position: "absolute",
                  left: 10,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-muted)",
                  pointerEvents: "none",
                }}
              />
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
                  onClick={() => setSearchQuery("")}
                  style={{
                    position: "absolute",
                    right: 6,
                    top: "50%",
                    transform: "translateY(-50%)",
                    border: "none",
                    background: "transparent",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    display: "inline-flex",
                    padding: 3,
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          {/* Empty State or Responsive Card Grid */}
          {workstreams.length === 0 ? (
            <div
              style={{
                padding: "48px 24px",
                borderRadius: "var(--radius-md, 10px)",
                border: "1px dashed var(--border-strong)",
                background: "var(--bg-surface)",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
              }}
            >
              <Layers size={28} color="var(--text-muted)" />
              <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)" }}>
                还没有需求工作流
              </div>
              <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 440, lineHeight: 1.55 }}>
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
            <div
              style={{
                padding: "40px 24px",
                borderRadius: "var(--radius-md, 10px)",
                border: "1px dashed var(--border-strong)",
                background: "var(--bg-surface)",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
                color: "var(--text-muted)",
              }}
            >
              <div style={{ fontSize: 13.5, color: "var(--text-primary)", fontWeight: 550 }}>
                当前筛选条件下暂无匹配的需求
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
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
          ) : (
            <div className="v2-ws-card-grid" data-testid="workstream-card-grid">
              {filteredWorkstreams.map((ws) => {
                const isArchived = ws.status === "archived";
                const phase: WorkstreamPhase = ws.phase ?? "in_progress";
                const coordinator = ws.coordinatorBotId ? botById.get(ws.coordinatorBotId) ?? null : null;
                const metrics = metricsByWorkstreamId.get(ws.id) ?? {
                  logicalSessionCount: ws.totalSessionCount,
                  activeLogicalCount: ws.activeSessionCount,
                  runningCount: 0,
                  pendingApprovalCount: 0,
                };
                const rawSummary = isArchived && ws.closureSummary?.trim() ? ws.closureSummary : ws.briefMd;
                const cleanedSummary = stripLeadingDuplicateHeading(rawSummary || "", ws.title);
                const snippet = stripMarkdownSummary(cleanedSummary, 140);
                const visibleTags = (ws.tags ?? []).slice(0, 4);
                const extraTags = Math.max(0, (ws.tags ?? []).length - visibleTags.length);

                return (
                  <div
                    key={ws.id}
                    onClick={() => onOpenWorkstream(ws.id)}
                    style={{
                      border: `1px solid ${metrics.pendingApprovalCount > 0 ? "var(--status-warn)" : "var(--border-hairline)"}`,
                      borderRadius: "var(--radius-md, 10px)",
                      padding: 15,
                      background: "var(--bg-surface)",
                      opacity: isArchived ? 0.84 : 1,
                      cursor: "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                      minWidth: 0,
                      transition: "border-color 120ms ease, background-color 120ms ease",
                    }}
                  >
                    {/* Title + Status/Phase + Pending Approval */}
                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWorkstream(ws.id);
                        }}
                        style={{
                          border: "none",
                          background: "transparent",
                          padding: 0,
                          margin: 0,
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          minWidth: 0,
                          flex: 1,
                          cursor: "pointer",
                          textAlign: "left",
                          color: "inherit",
                          fontFamily: "inherit",
                        }}
                      >
                        {isArchived ? (
                          <Archive size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                        ) : (
                          <Layers size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                        )}
                        <strong
                          title={ws.title}
                          style={{
                            fontSize: 14,
                            fontWeight: 650,
                            color: "var(--text-primary)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {ws.title}
                        </strong>
                      </button>
                      <span
                        className={`ui-badge ${isArchived ? "" : workstreamPhaseBadgeClass(phase)}`}
                        style={{ flexShrink: 0 }}
                      >
                        {isArchived ? "已归档" : WORKSTREAM_PHASE_LABELS[phase]}
                      </span>
                    </div>

                    {/* Coordinator + Pending Approval pills */}
                    {(coordinator || metrics.pendingApprovalCount > 0) && (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        {coordinator && (
                          <span className="ui-badge ui-badge-accent">
                            <Bot size={10} />
                            <span>负责人 · {coordinator.name}</span>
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
                            <span>待你审批 ({metrics.pendingApprovalCount})</span>
                          </button>
                        )}
                      </div>
                    )}

                    {/* Brief / Closure Summary Snippet */}
                    <div
                      style={{
                        fontSize: 12.5,
                        color: snippet ? "var(--text-secondary)" : "var(--text-faint)",
                        lineHeight: 1.55,
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                        minHeight: 38,
                      }}
                    >
                      {snippet || (isArchived ? "暂无结项摘要" : "暂无共享背景说明")}
                    </div>

                    {/* Tags */}
                    {visibleTags.length > 0 && (
                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                        {visibleTags.map((tag) => (
                          <span key={tag} className="ui-badge" style={{ fontSize: 10.5 }}>
                            #{tag}
                          </span>
                        ))}
                        {extraTags > 0 && (
                          <span className="ui-badge" style={{ fontSize: 10.5 }}>
                            +{extraTags}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Metrics Footer */}
                    <div
                      style={{
                        marginTop: "auto",
                        paddingTop: 8,
                        borderTop: "1px solid var(--border-hairline)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          fontVariantNumeric: "tabular-nums",
                          flexWrap: "wrap",
                        }}
                      >
                        <span
                          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                          title="折叠后的逻辑任务会话数（活跃 / 总计）"
                        >
                          {metrics.runningCount > 0 ? (
                            <span className="status-dot running" />
                          ) : (
                            <MessageSquare size={12} />
                          )}
                          <span>
                            {metrics.activeLogicalCount}/{metrics.logicalSessionCount} 会话
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }} title="按需文档数">
                          <FileText size={12} />
                          <span>{ws.docCount} 文档</span>
                        </span>
                        <span
                          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                          title="活跃关联 Worktrees 数"
                        >
                          <GitBranch size={12} />
                          <span>{ws.activeWorktreeCount} Worktree</span>
                        </span>
                      </div>
                      <span style={{ flexShrink: 0 }}>
                        {isArchived && ws.archivedAt
                          ? `归档于 ${formatRelativeTime(ws.archivedAt)}`
                          : `更新于 ${formatRelativeTime(ws.updatedAt)}`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        )}
      </div>
    </div>
  );
});
