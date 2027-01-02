import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  ArrowUpRight,
  Bot,
  Clock,
  FileText,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  Send,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  getSessionDisplayTitle,
  hubFetch,
  normalizePermissionCapability,
  WORKSTREAM_PHASE_LABELS,
  type BotSummary,
  type PendingApprovalRecord,
  type SessionSummary,
  type WorkstreamPhase,
  type WorkstreamRecord,
  type WorkstreamSummary,
} from "../../lib/api.js";
import { formatRelativeTime, stripMarkdownSummary } from "../../lib/rollover-chains.js";
import { isTauriDesktop } from "../../lib/tauri-bridge.js";
import { extractWorkstreamAnchors } from "./anchor-extractor.js";
import { WorkstreamAnchorChips } from "./WorkstreamAnchorStrip.js";
import {
  buildWorkstreamLogicalTasks,
  stripLeadingDuplicateHeading,
  WORKSTREAM_PHASE_ORDER,
  workstreamPhaseBadgeClass,
  type WorkstreamListCardMetrics,
} from "./helpers.js";

export interface WorkstreamQuickPeekDrawerProps {
  hubUrl?: string;
  workstream: WorkstreamSummary | null;
  sessions?: SessionSummary[];
  bots: BotSummary[];
  pendingApprovals?: PendingApprovalRecord[];
  metrics?: WorkstreamListCardMetrics;
  onClose: () => void;
  onOpenWorkstream: (workstreamId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onNavigateNeedsYou?: () => void;
  onRefresh?: () => void;
  onPhaseUpdated?: (workstreamId: string, phase: WorkstreamPhase) => void;
}

const MAX_RECENT_SESSIONS = 5;

/**
 * Non-disruptive in-place Quick Peek Slide-Over Drawer (right panel 480–520px on desktop;
 * Bottom Sheet on mobile <= 768px) for inspecting and acting on a Workstream without
 * unmounting the board.
 */
export const WorkstreamQuickPeekDrawer = memo(function WorkstreamQuickPeekDrawer({
  hubUrl,
  workstream,
  sessions,
  bots,
  pendingApprovals,
  metrics,
  onClose,
  onOpenWorkstream,
  onOpenSession,
  onNavigateNeedsYou,
  onRefresh,
  onPhaseUpdated,
}: WorkstreamQuickPeekDrawerProps) {
  const [phaseOverride, setPhaseOverride] = useState<WorkstreamPhase | null>(null);
  const [updatingPhase, setUpdatingPhase] = useState(false);
  const [dispatchPrompt, setDispatchPrompt] = useState("");
  const [dispatching, setDispatching] = useState(false);
  const [lastDispatchedSessionId, setLastDispatchedSessionId] = useState<string | null>(null);
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [botSelectionMeta, setBotSelectionMeta] = useState<{
    workstreamId: string | null;
    manual: boolean;
  }>({ workstreamId: null, manual: false });
  const panelRef = useRef<HTMLElement | null>(null);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const workstreamSessions = useMemo(() => {
    if (!workstream || !sessions || sessions.length === 0) return [];
    return sessions.filter((s) => s.workstreamId === workstream.id);
  }, [workstream, sessions]);

  const recentTasks = useMemo(
    () => buildWorkstreamLogicalTasks(workstreamSessions, pendingApprovals).slice(0, MAX_RECENT_SESSIONS),
    [workstreamSessions, pendingApprovals],
  );

  const defaultBotId = useMemo(() => {
    if (workstream?.coordinatorBotId && botById.has(workstream.coordinatorBotId)) {
      return workstream.coordinatorBotId;
    }
    const recentBotId = recentTasks[0]?.latest.botId;
    if (recentBotId && botById.has(recentBotId)) {
      return recentBotId;
    }
    return bots[0]?.id ?? "";
  }, [workstream?.coordinatorBotId, recentTasks, botById, bots]);

  // Reset per-workstream transient state when switching target workstream
  useEffect(() => {
    setPhaseOverride(null);
    setDispatchPrompt("");
    setDispatching(false);
    setLastDispatchedSessionId(null);
    setSelectedBotId(defaultBotId);
    setBotSelectionMeta({ workstreamId: workstream?.id ?? null, manual: false });
  }, [workstream?.id]);

  // Keep selectedBotId synced with smart default unless user manually picked a valid Bot
  useEffect(() => {
    const currentWsId = workstream?.id ?? null;
    if (botSelectionMeta.workstreamId !== currentWsId) {
      setSelectedBotId(defaultBotId);
      setBotSelectionMeta({ workstreamId: currentWsId, manual: false });
      return;
    }
    const selectionInvalid = !selectedBotId || !botById.has(selectedBotId);
    if (!botSelectionMeta.manual || selectionInvalid) {
      if (selectedBotId !== defaultBotId) {
        setSelectedBotId(defaultBotId);
      }
      if (selectionInvalid && botSelectionMeta.manual) {
        setBotSelectionMeta({ workstreamId: currentWsId, manual: false });
      }
    }
  }, [workstream?.id, defaultBotId, selectedBotId, botSelectionMeta, botById]);

  const effectiveSelectedBotId =
    botSelectionMeta.workstreamId === (workstream?.id ?? null) &&
    selectedBotId &&
    botById.has(selectedBotId)
      ? selectedBotId
      : defaultBotId;

  const dispatchBot = useMemo(
    () => (effectiveSelectedBotId ? botById.get(effectiveSelectedBotId) ?? null : null),
    [effectiveSelectedBotId, botById],
  );

  // Close cleanly on Escape key
  useEffect(() => {
    if (!workstream) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [workstream, onClose]);

  const anchors = useMemo(
    () => (workstream ? extractWorkstreamAnchors(workstream) : null),
    [
      workstream?.title,
      workstream?.briefMd,
      workstream?.closureSummary,
      workstream?.tags,
      workstream?.createdAt,
      workstream?.updatedAt,
    ],
  );

  const handlePhaseChange = useCallback(
    async (nextPhase: WorkstreamPhase) => {
      if (!workstream || !hubUrl || workstream.status === "archived") return;
      setUpdatingPhase(true);
      setPhaseOverride(nextPhase);
      try {
        await hubFetch<{ workstream: WorkstreamRecord }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstream.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ phase: nextPhase }),
          },
        );
        toast.success(`已更新需求阶段：${WORKSTREAM_PHASE_LABELS[nextPhase]}`);
        onPhaseUpdated?.(workstream.id, nextPhase);
        onRefresh?.();
      } catch (err) {
        setPhaseOverride(null);
        toast.error(err instanceof Error ? err.message : "更新需求阶段失败");
      } finally {
        setUpdatingPhase(false);
      }
    },
    [hubUrl, workstream, onPhaseUpdated, onRefresh],
  );

  const handleQuickDispatch = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!workstream || !hubUrl || workstream.status === "archived") return;
      const trimmed = dispatchPrompt.trim();
      if (!trimmed || dispatching) return;

      const targetBot = dispatchBot;
      if (!targetBot) {
        toast.error("当前没有可用的目标 Bot，请先创建 Bot");
        return;
      }

      setDispatching(true);
      try {
        const titlePreview = trimmed.replace(/\s+/g, " ").slice(0, 60);
        const created = await hubFetch<{ session: SessionSummary }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstream.id)}/sessions`,
          {
            method: "POST",
            body: JSON.stringify({
              botId: targetBot.id,
              title: titlePreview,
              contextMode: "standard",
              source: isTauriDesktop() ? "desktop" : "web",
            }),
          },
        );

        const sessionId = created.session.id;
        const effectiveCwd = created.session.worktreePath || targetBot.homeDir || "";
        const permissionLevel = normalizePermissionCapability(targetBot.permissionPolicy);

        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
          method: "POST",
          headers: {
            "x-caller-id": "nous-cockpit",
            "idempotency-key": `ws_quick_dispatch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          },
          body: JSON.stringify({
            userPrompt: trimmed,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            permissionLevel,
          }),
        });

        setDispatchPrompt("");
        setLastDispatchedSessionId(sessionId);
        toast.success(`已向 ${targetBot.name} 派发需求任务`);
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "快速派发任务失败");
      } finally {
        setDispatching(false);
      }
    },
    [workstream, hubUrl, dispatchPrompt, dispatching, dispatchBot, onRefresh],
  );

  if (!workstream || !anchors) return null;

  const isArchived = workstream.status === "archived";
  const currentPhase: WorkstreamPhase = phaseOverride ?? workstream.phase ?? "in_progress";
  const coordinator = workstream.coordinatorBotId
    ? botById.get(workstream.coordinatorBotId) ?? null
    : null;

  const pendingApprovalCount = metrics?.pendingApprovalCount ?? 0;
  const activeSessionCount = metrics?.activeLogicalCount ?? workstream.activeSessionCount;
  const totalSessionCount = metrics?.logicalSessionCount ?? workstream.totalSessionCount;
  const runningCount = metrics?.runningCount ?? 0;

  const rawSummary =
    isArchived && workstream.closureSummary?.trim()
      ? workstream.closureSummary
      : workstream.briefMd;
  const cleanedSummary = stripLeadingDuplicateHeading(rawSummary || "", workstream.title);
  const excerpt = stripMarkdownSummary(cleanedSummary, 320);
  const visibleTags = (workstream.tags ?? []).slice(0, 8);

  return (
    <div
      className="v2-ws-peek-backdrop"
      data-testid="workstream-quick-peek-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        ref={panelRef}
        className="v2-ws-peek-drawer"
        data-testid="workstream-quick-peek-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`快速预览：${workstream.title}`}
      >
        {/* Mobile bottom-sheet drag handle */}
        <div className="v2-ws-peek-sheet-handle" aria-hidden="true" />

        {/* Drawer Header */}
        <div className="v2-ws-peek-header">
          <div className="v2-ws-peek-title-wrap">
            <div className="v2-ws-peek-title-row">
              {isArchived ? (
                <Archive size={15} color="var(--text-muted)" style={{ flexShrink: 0 }} />
              ) : (
                <Layers size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              )}
              <h2 className="v2-ws-peek-title" title={workstream.title}>
                {workstream.title}
              </h2>
            </div>

            <div className="v2-ws-peek-meta-row">
              {!isArchived && hubUrl ? (
                <select
                  aria-label="快速切换需求阶段"
                  data-testid="workstream-quick-peek-phase-select"
                  className="ui-select"
                  value={currentPhase}
                  disabled={updatingPhase}
                  onChange={(e) => void handlePhaseChange(e.target.value as WorkstreamPhase)}
                  style={{
                    width: "auto",
                    height: 24,
                    padding: "0 24px 0 8px",
                    fontSize: 11.5,
                    fontWeight: 550,
                    borderRadius: 999,
                    flexShrink: 0,
                  }}
                >
                  {WORKSTREAM_PHASE_ORDER.map((phaseKey) => (
                    <option key={phaseKey} value={phaseKey}>
                      {WORKSTREAM_PHASE_LABELS[phaseKey]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className={`ui-badge ${isArchived ? "" : workstreamPhaseBadgeClass(currentPhase)}`}>
                  {isArchived ? "已归档" : WORKSTREAM_PHASE_LABELS[currentPhase]}
                </span>
              )}

              {coordinator && (
                <span className="ui-badge ui-badge-accent">
                  <Bot size={10.5} />
                  <span>负责人 · {coordinator.name}</span>
                </span>
              )}

              {runningCount > 0 && (
                <span className="ui-badge ui-badge-accent" style={{ fontVariantNumeric: "tabular-nums" }}>
                  <span className="status-dot running" />
                  <span>{runningCount} 运行中</span>
                </span>
              )}

              <span className="v2-ws-peek-time">
                <Clock size={11} />
                <span>
                  {isArchived && workstream.archivedAt
                    ? `归档于 ${formatRelativeTime(workstream.archivedAt)}`
                    : anchors.stayDays > 0
                      ? `更新于 ${formatRelativeTime(workstream.updatedAt)} · 停留 ${anchors.stayDays} 天`
                      : `更新于 ${formatRelativeTime(workstream.updatedAt)}`}
                </span>
              </span>
            </div>
          </div>

          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs v2-ws-peek-close-btn"
            data-testid="workstream-quick-peek-close"
            aria-label="关闭快速预览"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="v2-ws-peek-body">
          {/* Pending L2 Approval Alert */}
          {pendingApprovalCount > 0 && (
            <div className="v2-ws-peek-alert" data-testid="workstream-quick-peek-approval-alert">
              <div className="v2-ws-peek-alert-main">
                <ShieldAlert size={15} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                <div>
                  <div className="v2-ws-peek-alert-title">
                    有 {pendingApprovalCount} 条待你处理的 L2 高危审批
                  </div>
                  <div className="v2-ws-peek-alert-desc">
                    本需求下存在等待确认的外部写操作或敏感命令，请及时审批以免阻塞推进。
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                onClick={() => {
                  if (onNavigateNeedsYou) {
                    onNavigateNeedsYou();
                  } else {
                    onOpenWorkstream(workstream.id);
                  }
                }}
              >
                前往处理
              </button>
            </div>
          )}

          {/* Compact Operational Counters */}
          <div className="v2-ws-peek-stats-row">
            <div className="v2-ws-peek-stat">
              <MessageSquare size={12.5} color="var(--text-muted)" />
              <span>
                {activeSessionCount}/{totalSessionCount} 会话
              </span>
            </div>
            <div className="v2-ws-peek-stat">
              <FileText size={12.5} color="var(--text-muted)" />
              <span>{workstream.docCount} 文档</span>
            </div>
            <div className="v2-ws-peek-stat">
              <GitBranch size={12.5} color="var(--text-muted)" />
              <span>{workstream.activeWorktreeCount} 活跃 Worktree</span>
            </div>
          </div>

          {/* Extracted Anchors */}
          {anchors.hasAnyAnchor && (
            <section className="v2-ws-peek-section">
              <div className="v2-ws-peek-section-label">关键锚点与外部链接</div>
              <WorkstreamAnchorChips anchors={anchors} interactive />
            </section>
          )}

          {/* Brief / Closure Summary Excerpt */}
          <section className="v2-ws-peek-section">
            <div className="v2-ws-peek-section-label">
              {isArchived ? "结项摘要" : "共享背景摘要"}
            </div>
            <div className="v2-ws-peek-excerpt">
              {excerpt || (isArchived ? "暂无结项摘要" : "暂无共享背景说明，可在完整工作区补充。")}
            </div>
            {visibleTags.length > 0 && (
              <div className="v2-ws-peek-tags">
                {visibleTags.map((tag) => (
                  <span key={tag} className="ui-badge" style={{ fontSize: 10.5 }}>
                    #{tag}
                  </span>
                ))}
              </div>
            )}
          </section>

          {/* Recent Linked Sessions */}
          <section className="v2-ws-peek-section">
            <div className="v2-ws-peek-section-head">
              <span className="v2-ws-peek-section-label">
                近期关联会话 ({recentTasks.length})
              </span>
            </div>

            {recentTasks.length === 0 ? (
              <div className="v2-ws-peek-empty-sessions">
                暂无关联会话，可在下方快速派发指令或进入完整工作区新建阶段会话。
              </div>
            ) : (
              <div className="v2-ws-peek-session-list" data-testid="workstream-quick-peek-sessions">
                {recentTasks.map((task) => {
                  const s = task.latest;
                  const sBot = botById.get(s.botId);
                  const isRunning = s.status === "running" || s.status === "checkpointing";
                  return (
                    <div key={s.id} className="v2-ws-peek-session-row">
                      <div className="v2-ws-peek-session-main">
                        <span
                          className={`status-dot ${isRunning ? "running" : task.statusMeta.dotClass}`}
                          style={{ flexShrink: 0 }}
                        />
                        <div className="v2-ws-peek-session-text">
                          <div className="v2-ws-peek-session-title" title={getSessionDisplayTitle(s)}>
                            {getSessionDisplayTitle(s)}
                          </div>
                          <div className="v2-ws-peek-session-sub">
                            {sBot && <span>{sBot.name}</span>}
                            {task.stageTag && <span>· {task.stageTag}</span>}
                            <span>· {task.totalTurns} 轮</span>
                            <span>· {formatRelativeTime(s.updatedAt)}</span>
                          </div>
                        </div>
                      </div>
                      {onOpenSession && (
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`workstream-quick-peek-open-session-${s.id}`}
                          onClick={() => onOpenSession(s.id)}
                        >
                          <span>打开会话</span>
                          <ArrowUpRight size={11.5} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Compact Quick Dispatch Input */}
          {!isArchived && hubUrl && (
            <section className="v2-ws-peek-section">
              <div className="v2-ws-peek-dispatch-head">
                <div className="v2-ws-peek-dispatch-target">
                  <label
                    htmlFor="workstream-quick-dispatch-bot-select"
                    className="v2-ws-peek-section-label"
                  >
                    快速派发给
                  </label>
                  <select
                    id="workstream-quick-dispatch-bot-select"
                    aria-label="选择派发目标 Bot"
                    data-testid="workstream-quick-dispatch-bot-select"
                    className="ui-select ui-select-sm v2-ws-peek-dispatch-bot-select"
                    value={effectiveSelectedBotId}
                    disabled={dispatching || bots.length === 0}
                    onChange={(e) => {
                      setSelectedBotId(e.target.value);
                      setBotSelectionMeta({
                        workstreamId: workstream.id,
                        manual: true,
                      });
                    }}
                  >
                    {bots.length === 0 ? (
                      <option value="">暂无可用 Bot</option>
                    ) : (
                      bots.map((bot) => (
                        <option key={bot.id} value={bot.id}>
                          {bot.id === workstream.coordinatorBotId
                            ? `${bot.name} (负责人)`
                            : bot.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                {lastDispatchedSessionId && onOpenSession && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-subtle ui-btn-xs v2-ws-peek-dispatch-open-btn"
                    data-testid="workstream-quick-dispatch-open-session"
                    onClick={() => onOpenSession(lastDispatchedSessionId)}
                  >
                    <span>打开刚创建会话</span>
                    <ArrowUpRight size={11.5} />
                  </button>
                )}
              </div>
              <form
                className="v2-ws-peek-dispatch-form"
                data-testid="workstream-quick-dispatch-form"
                onSubmit={(e) => void handleQuickDispatch(e)}
              >
                <input
                  type="text"
                  className="ui-input v2-ws-peek-dispatch-input"
                  data-testid="workstream-quick-dispatch-input"
                  aria-label={
                    dispatchBot
                      ? `快速向 ${dispatchBot.name} 派发指令`
                      : "快速向目标 Bot 派发指令"
                  }
                  placeholder={
                    dispatchBot
                      ? `向 ${dispatchBot.name} 派发本需求的新任务指令...`
                      : "暂无可用 Bot"
                  }
                  value={dispatchPrompt}
                  disabled={dispatching || !dispatchBot}
                  onChange={(e) => setDispatchPrompt(e.target.value)}
                />
                <button
                  type="submit"
                  className="ui-btn ui-btn-subtle ui-btn-sm"
                  data-testid="workstream-quick-dispatch-submit"
                  disabled={dispatching || !dispatchBot || !dispatchPrompt.trim()}
                  title="创建需求关联会话并发送指令"
                >
                  {dispatching ? <Loader2 size={13} className="nous-spin" /> : <Send size={13} />}
                  <span>派发</span>
                </button>
              </form>
            </section>
          )}
        </div>

        {/* Sticky Primary Footer CTA */}
        <div className="v2-ws-peek-footer">
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            data-testid="workstream-quick-peek-open-full"
            onClick={() => onOpenWorkstream(workstream.id)}
          >
            <span>进入完整工作区</span>
            <ArrowUpRight size={14} />
          </button>
        </div>
      </aside>
    </div>
  );
});
