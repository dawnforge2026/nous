import { memo, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  FileText,
  ListChecks,
  Loader2,
  Play,
  Sparkles,
  X,
} from "lucide-react";
import type { PlanEntry, SessionDerivedState, SessionPlanSnapshot } from "../lib/api.js";
import { formatLocalTimeHm, formatWakeupCountdown } from "../lib/rollover-chains.js";

export interface SessionPlanSummary {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  pct: number;
  currentEntry: PlanEntry | null;
  allCompleted: boolean;
  isIdleComplete: boolean;
  badgeText: string;
  priorCompleted: number;
  priorCompletedSummaries: string[];
}

/**
 * Computes consistent progress metrics for both `<SessionPlanBar />` above the Composer
 * and compact sidebar/Workstream `2/5` progress badges (PR-B-1).
 * Across Rollover chains, merges `priorCompletedCount` so total progress stays continuous
 * (e.g. `3/6` rather than resetting to `0/3`).
 */
export function summarizeSessionPlan(
  plan: SessionPlanSnapshot | null | undefined,
  sessionStatus?: string,
  fallbackPriorCompletedCount?: number,
  fallbackPriorCompletedSummaries?: readonly string[],
): SessionPlanSummary | null {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length === 0) {
    return null;
  }

  let completedInCurrent = 0;
  let inProgress = 0;
  let pending = 0;
  let currentEntry: PlanEntry | null = null;

  for (const entry of plan.entries) {
    if (entry.status === "completed") {
      completedInCurrent += 1;
    } else if (entry.status === "in_progress") {
      inProgress += 1;
      if (!currentEntry) currentEntry = entry;
    } else {
      pending += 1;
    }
  }

  if (!currentEntry) {
    currentEntry = plan.entries.find((e) => e.status === "pending") ?? null;
  }

  const rawPriorCount =
    typeof plan.priorCompletedCount === "number" && plan.priorCompletedCount > 0
      ? Math.trunc(plan.priorCompletedCount)
      : typeof fallbackPriorCompletedCount === "number" && fallbackPriorCompletedCount > 0
        ? Math.trunc(fallbackPriorCompletedCount)
        : 0;
  const priorCompleted = Math.max(0, rawPriorCount);
  const priorCompletedSummaries =
    Array.isArray(plan.priorCompletedSummaries) && plan.priorCompletedSummaries.length > 0
      ? plan.priorCompletedSummaries
      : priorCompleted > 0 && Array.isArray(fallbackPriorCompletedSummaries)
        ? [...fallbackPriorCompletedSummaries]
        : [];

  const total = plan.entries.length + priorCompleted;
  const completed = completedInCurrent + priorCompleted;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const allCompleted = completed === total && total > 0;
  const isIdleComplete = allCompleted && (sessionStatus === "idle" || sessionStatus === "closed");

  return {
    total,
    completed,
    inProgress,
    pending,
    pct,
    currentEntry,
    allCompleted,
    isIdleComplete,
    badgeText: `${completed}/${total}`,
    priorCompleted,
    priorCompletedSummaries,
  };
}

export interface SessionPlanHeaderState {
  mode:
    | "idle_complete"
    | "completed"
    | "running"
    | "waiting_delegation"
    | "waiting_wakeup"
    | "error"
    | "paused";
  isRunning: boolean;
  label: string;
  stepPrefix: string | null;
  stepText: string;
}

export interface SessionWakeupPreview {
  id?: string;
  name?: string;
  runAt: number;
  count?: number;
}

function formatDelegationWaitTarget(
  count: number,
  targets?: readonly string[] | null,
): string {
  const effectiveCount = Math.max(1, Math.trunc(count || 1));
  const cleanTargets = (targets ?? [])
    .map((t) => (typeof t === "string" ? t.trim() : ""))
    .filter(Boolean);
  if (cleanTargets.length === 1 && effectiveCount === 1) {
    return `等待 ${cleanTargets[0]} 回报`;
  }
  if (cleanTargets.length > 0) {
    const preview =
      cleanTargets.length <= 2
        ? cleanTargets.join("、")
        : `${cleanTargets.slice(0, 2).join("、")}…`;
    return `等待 ${effectiveCount} 项委派（${preview}）`;
  }
  return `等待 ${effectiveCount} 项委派`;
}

/**
 * Resolves header state and copy for `<SessionPlanBar />`:
 * - Priority when not all steps completed:
 *   `running` -> `waiting_delegation` -> `waiting_wakeup` -> `error` -> calm `paused`.
 * - Across Rollover chains with `priorCompleted > 0`, displays continuous `总进度 {completed}/{total}`.
 */
export function resolveSessionPlanHeaderState(
  summary: SessionPlanSummary,
  sessionStatus?: string,
  opts?: {
    derivedState?: SessionDerivedState | null;
    nextWakeupAt?: number | null;
    activeDelegationsCount?: number | null;
    activeDelegationTargets?: readonly string[] | null;
    nowMs?: number;
  },
): SessionPlanHeaderState {
  const normalizedStatus = typeof sessionStatus === "string" ? sessionStatus.trim() : "";
  const isRunning = normalizedStatus
    ? normalizedStatus === "running" ||
      normalizedStatus === "checkpointing" ||
      normalizedStatus === "awaiting_approval"
    : summary.inProgress > 0;

  const delegationCount =
    typeof opts?.activeDelegationsCount === "number" &&
    Number.isFinite(opts.activeDelegationsCount) &&
    opts.activeDelegationsCount > 0
      ? Math.trunc(opts.activeDelegationsCount)
      : 0;

  const isWaitingDelegation =
    !isRunning &&
    (opts?.derivedState === "waiting_delegation" ||
      ((!normalizedStatus || normalizedStatus === "idle") && delegationCount > 0));

  const hasPendingWakeup =
    !isRunning &&
    !isWaitingDelegation &&
    (opts?.derivedState === "waiting_wakeup" ||
      ((!normalizedStatus || normalizedStatus === "idle") &&
        typeof opts?.nextWakeupAt === "number" &&
        Number.isFinite(opts.nextWakeupAt) &&
        opts.nextWakeupAt > 0));

  const isError =
    !isRunning &&
    !isWaitingDelegation &&
    !hasPendingWakeup &&
    (opts?.derivedState === "error" || normalizedStatus === "interrupted_unknown");

  if (summary.isIdleComplete && !isWaitingDelegation && !hasPendingWakeup) {
    return {
      mode: "idle_complete",
      isRunning: false,
      label: `已完成 ${summary.completed}/${summary.total}`,
      stepPrefix: null,
      stepText: "",
    };
  }

  if (summary.allCompleted && !isWaitingDelegation && !hasPendingWakeup) {
    return {
      mode: "completed",
      isRunning,
      label: `已完成 ${summary.completed}/${summary.total}`,
      stepPrefix: null,
      stepText: "",
    };
  }

  const ratioLabel =
    summary.priorCompleted > 0
      ? `总进度 ${summary.completed}/${summary.total}`
      : `${summary.completed}/${summary.total}`;

  if (isRunning) {
    const stepText = summary.currentEntry
      ? summary.currentEntry.activeForm?.trim() || summary.currentEntry.content
      : "";
    return {
      mode: "running",
      isRunning: true,
      label: summary.priorCompleted > 0 ? `进行中 · ${ratioLabel}` : `进行中 ${ratioLabel}`,
      stepPrefix: stepText ? "· 当前：" : null,
      stepText,
    };
  }

  if (isWaitingDelegation) {
    const waitTarget = formatDelegationWaitTarget(
      delegationCount > 0 ? delegationCount : 1,
      opts?.activeDelegationTargets,
    );
    const stepText =
      !summary.allCompleted && summary.currentEntry
        ? summary.currentEntry.activeForm?.trim() || summary.currentEntry.content
        : "";
    return {
      mode: "waiting_delegation",
      isRunning: false,
      label: `协作进行中 · ${waitTarget} · ${ratioLabel}`,
      stepPrefix: stepText ? "· 当前：" : null,
      stepText,
    };
  }

  if (hasPendingWakeup) {
    const hm = opts?.nextWakeupAt ? formatLocalTimeHm(opts.nextWakeupAt) : "";
    const countdown = opts?.nextWakeupAt
      ? formatWakeupCountdown(opts.nextWakeupAt, opts.nowMs)
      : "";
    const wakeupLabel = hm
      ? `等待定时唤醒 · ${hm}（${countdown}）`
      : "等待定时唤醒";
    return {
      mode: "waiting_wakeup",
      isRunning: false,
      label: wakeupLabel,
      stepPrefix: summary.total > 0 ? "· " : null,
      stepText: summary.total > 0 ? ratioLabel : "",
    };
  }

  const stepText = summary.currentEntry
    ? summary.currentEntry.content?.trim() || summary.currentEntry.activeForm?.trim() || ""
    : "";

  if (isError) {
    return {
      mode: "error",
      isRunning: false,
      label: summary.priorCompleted > 0 ? `执行异常 · ${ratioLabel}` : `执行异常 ${ratioLabel}`,
      stepPrefix: stepText ? "· 停在：" : null,
      stepText,
    };
  }

  return {
    mode: "paused",
    isRunning: false,
    label: `待继续 · ${ratioLabel}`,
    stepPrefix: stepText ? "· 下一步：" : null,
    stepText,
  };
}

export interface SessionPlanBarProps {
  plan: SessionPlanSnapshot | null | undefined;
  sessionStatus?: string;
  sessionDerivedState?: SessionDerivedState | null;
  activeDelegationsCount?: number;
  activeDelegationTargets?: readonly string[];
  pendingWakeup?: SessionWakeupPreview | null;
  priorCompletedCount?: number;
  priorCompletedSummaries?: readonly string[];
  wakeupActionBusy?: boolean;
  onTriggerWakeupNow?: () => void | Promise<void>;
  onCancelWakeup?: () => void | Promise<void>;
  onOpenScheduleInspector?: () => void;
  onOpenCollaborationInspector?: () => void;
  defaultExpanded?: boolean;
  nowMs?: number;
}

/**
 * Sticky micro-level task progress, active collaboration & waiting-wakeup bar rendered directly above the Conversation Composer.
 */
export const SessionPlanBar = memo(function SessionPlanBar({
  plan,
  sessionStatus,
  sessionDerivedState,
  activeDelegationsCount = 0,
  activeDelegationTargets,
  pendingWakeup = null,
  priorCompletedCount,
  priorCompletedSummaries,
  wakeupActionBusy = false,
  onTriggerWakeupNow,
  onCancelWakeup,
  onOpenScheduleInspector,
  onOpenCollaborationInspector,
  defaultExpanded = false,
  nowMs,
}: SessionPlanBarProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showMarkdown, setShowMarkdown] = useState(false);
  const [tickNow, setTickNow] = useState(() => nowMs ?? Date.now());

  const normalizedStatus = typeof sessionStatus === "string" ? sessionStatus.trim() : "";
  const isStatusRunning =
    normalizedStatus === "running" ||
    normalizedStatus === "checkpointing" ||
    normalizedStatus === "awaiting_approval";
  const effectiveDelegationCount =
    typeof activeDelegationsCount === "number" &&
    Number.isFinite(activeDelegationsCount) &&
    activeDelegationsCount > 0
      ? Math.trunc(activeDelegationsCount)
      : 0;
  const isWaitingDelegationContext =
    !isStatusRunning &&
    (sessionDerivedState === "waiting_delegation" ||
      ((!normalizedStatus || normalizedStatus === "idle") && effectiveDelegationCount > 0));

  const activeWakeupAt =
    pendingWakeup && typeof pendingWakeup.runAt === "number" && pendingWakeup.runAt > 0
      ? pendingWakeup.runAt
      : null;
  const isWaitingWakeupContext =
    !isStatusRunning &&
    !isWaitingDelegationContext &&
    (sessionDerivedState === "waiting_wakeup" ||
      ((!normalizedStatus || normalizedStatus === "idle") && activeWakeupAt !== null));

  useEffect(() => {
    if (nowMs !== undefined) {
      setTickNow(nowMs);
      return;
    }
    if (!isWaitingWakeupContext || !activeWakeupAt) return;
    setTickNow(Date.now());
    const timer = setInterval(() => setTickNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isWaitingWakeupContext, activeWakeupAt, nowMs]);

  const effectiveNow = nowMs ?? tickNow;
  const summary = summarizeSessionPlan(
    plan,
    sessionStatus,
    priorCompletedCount,
    priorCompletedSummaries,
  );

  // Render standalone indigo waiting_delegation or cyan wakeup bar even when no micro-plan is attached yet
  if (!plan || !summary) {
    if (isWaitingDelegationContext) {
      const waitTarget = formatDelegationWaitTarget(
        effectiveDelegationCount > 0 ? effectiveDelegationCount : 1,
        activeDelegationTargets,
      );
      return (
        <div className="nous-plan-tray-wrap">
          <div className="nous-plan-tray-inner">
            <div
              className="nous-plan-bar nous-plan-floating"
              data-testid="session-plan-bar"
              data-expanded="false"
              data-complete="false"
              data-state="waiting_delegation"
            >
              <div className="nous-plan-bar-header">
                {onOpenCollaborationInspector ? (
                  <button
                    type="button"
                    onClick={() => onOpenCollaborationInspector()}
                    style={{
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      margin: 0,
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      minWidth: 0,
                      flex: 1,
                      height: "100%",
                      cursor: "pointer",
                      textAlign: "left",
                      color: "inherit",
                    }}
                  >
                    <Loader2
                      size={13.5}
                      className="animate-spin nous-plan-delegation-accent"
                      style={{ flexShrink: 0 }}
                    />
                    <span
                      className="nous-plan-delegation-accent"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                        fontVariantNumeric: "tabular-nums",
                      }}
                      title={`协作进行中 · ${waitTarget}`}
                    >
                      协作进行中 · {waitTarget}
                    </span>
                  </button>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
                    <Loader2
                      size={13.5}
                      className="animate-spin nous-plan-delegation-accent"
                      style={{ flexShrink: 0 }}
                    />
                    <span
                      className="nous-plan-delegation-accent"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                        fontVariantNumeric: "tabular-nums",
                      }}
                      title={`协作进行中 · ${waitTarget}`}
                    >
                      协作进行中 · {waitTarget}
                    </span>
                  </div>
                )}
                {onOpenCollaborationInspector && (
                  <div
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
                  >
                    <button
                      type="button"
                      data-testid="planbar-open-collab-btn"
                      className="ui-btn ui-btn-xs"
                      onClick={() => onOpenCollaborationInspector()}
                      style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                    >
                      <Sparkles size={10} />
                      <span>查看协作</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (!isWaitingWakeupContext) return null;
    const hm = activeWakeupAt ? formatLocalTimeHm(activeWakeupAt) : "";
    const countdown = activeWakeupAt ? formatWakeupCountdown(activeWakeupAt, effectiveNow) : "";
    const wakeupLabel = hm ? `等待定时唤醒 · ${hm}（${countdown}）` : "等待定时唤醒";
    const extraCount = (pendingWakeup?.count ?? 1) > 1 ? pendingWakeup!.count! : 0;

    return (
      <div className="nous-plan-tray-wrap">
        <div className="nous-plan-tray-inner">
          <div
            className="nous-plan-bar nous-plan-floating"
            data-testid="session-plan-bar"
            data-expanded="false"
            data-complete="false"
            data-state="waiting_wakeup"
          >
            <div className="nous-plan-bar-header">
              {onOpenScheduleInspector ? (
                <button
                  type="button"
                  onClick={() => onOpenScheduleInspector()}
                  style={{
                    border: "none",
                    background: "transparent",
                    padding: 0,
                    margin: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    minWidth: 0,
                    flex: 1,
                    height: "100%",
                    cursor: "pointer",
                    textAlign: "left",
                    color: "inherit",
                  }}
                >
                  <Clock size={13.5} style={{ color: "var(--accent-info)", flexShrink: 0 }} />
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--accent-info)",
                      flexShrink: 0,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {wakeupLabel}
                  </span>
                  {pendingWakeup?.name && (
                    <span
                      style={{
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                      title={pendingWakeup.name}
                    >
                      · {pendingWakeup.name}
                    </span>
                  )}
                  {extraCount > 1 && (
                    <span className="ui-badge ui-badge-info mono" style={{ flexShrink: 0, fontSize: 10 }}>
                      共 {extraCount} 项
                    </span>
                  )}
                </button>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
                  <Clock size={13.5} style={{ color: "var(--accent-info)", flexShrink: 0 }} />
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--accent-info)",
                      flexShrink: 0,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {wakeupLabel}
                  </span>
                  {pendingWakeup?.name && (
                    <span
                      style={{
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                      title={pendingWakeup.name}
                    >
                      · {pendingWakeup.name}
                    </span>
                  )}
                  {extraCount > 1 && (
                    <span className="ui-badge ui-badge-info mono" style={{ flexShrink: 0, fontSize: 10 }}>
                      共 {extraCount} 项
                    </span>
                  )}
                </div>
              )}
              <div
                style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
              >
                {onTriggerWakeupNow && (
                  <button
                    type="button"
                    data-testid="planbar-trigger-wakeup-btn"
                    className="ui-btn ui-btn-xs"
                    disabled={wakeupActionBusy}
                    onClick={() => void onTriggerWakeupNow()}
                    style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                  >
                    <Play size={10} />
                    <span>立即唤醒</span>
                  </button>
                )}
                {onCancelWakeup && (
                  <button
                    type="button"
                    data-testid="planbar-cancel-wakeup-btn"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    disabled={wakeupActionBusy}
                    onClick={() => void onCancelWakeup()}
                    style={{ height: 22, padding: "0 7px", fontSize: 11, color: "var(--text-muted)" }}
                  >
                    <X size={11} />
                    <span>取消唤醒</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const headerState = resolveSessionPlanHeaderState(summary, sessionStatus, {
    derivedState: sessionDerivedState,
    nextWakeupAt: activeWakeupAt,
    activeDelegationsCount: effectiveDelegationCount,
    activeDelegationTargets,
    nowMs: effectiveNow,
  });
  const { isRunning } = headerState;
  const isWaitingDelegation = headerState.mode === "waiting_delegation";
  const isWaitingWakeup = headerState.mode === "waiting_wakeup";
  const isError = headerState.mode === "error";
  const hasRawMarkdown = Boolean(plan.markdown && plan.markdown.trim().length > 0);
  const extraCount = (pendingWakeup?.count ?? 1) > 1 ? pendingWakeup!.count! : 0;
  const isCompactCompletePill =
    summary.isIdleComplete && !isWaitingDelegation && !isWaitingWakeup && !expanded;

  return (
    <div className="nous-plan-tray-wrap">
      <div className="nous-plan-tray-inner">
        <div
          className={`nous-plan-bar ${isCompactCompletePill ? "nous-plan-pill-complete" : "nous-plan-floating"}`}
          data-testid="session-plan-bar"
          data-expanded={expanded ? "true" : "false"}
          data-complete={
            summary.isIdleComplete && !isWaitingDelegation && !isWaitingWakeup ? "true" : "false"
          }
          data-state={headerState.mode}
          data-compact-pill={isCompactCompletePill ? "true" : "false"}
        >
          <div
            className="nous-plan-bar-header"
            style={{ paddingRight: isCompactCompletePill ? 9 : 10 }}
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              style={{
                border: "none",
                background: "transparent",
                padding: 0,
                margin: 0,
                display: "flex",
                alignItems: "center",
                gap: 6,
                minWidth: 0,
                flex: isCompactCompletePill ? "0 1 auto" : 1,
                height: "100%",
                cursor: "pointer",
                textAlign: "left",
                color: "inherit",
              }}
            >
              {isWaitingDelegation ? (
                <Loader2
                  size={13.5}
                  className="animate-spin nous-plan-delegation-accent"
                  style={{ flexShrink: 0 }}
                />
              ) : isWaitingWakeup ? (
                <Clock size={13.5} style={{ color: "var(--accent-info)", flexShrink: 0 }} />
              ) : summary.allCompleted ? (
                <CheckCircle2 size={13.5} style={{ color: "var(--status-ok)", flexShrink: 0 }} />
              ) : isRunning ? (
                <Loader2
                  size={13.5}
                  className="animate-spin"
                  style={{ color: "var(--accent-primary)", flexShrink: 0 }}
                />
              ) : isError ? (
                <AlertTriangle size={13.5} style={{ color: "var(--status-danger)", flexShrink: 0 }} />
              ) : (
                <ListChecks size={13.5} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
              )}

              {headerState.mode === "idle_complete" ? (
                <span
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    fontWeight: 500,
                    fontVariantNumeric: "tabular-nums",
                    whiteSpace: "nowrap",
                  }}
                >
                  {headerState.label}
                </span>
              ) : headerState.mode === "completed" ? (
                <span
                  style={{
                    fontSize: 12,
                    color: "var(--status-ok)",
                    fontWeight: 600,
                    fontVariantNumeric: "tabular-nums",
                    whiteSpace: "nowrap",
                  }}
                >
                  {headerState.label}
                </span>
              ) : (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    minWidth: 0,
                    fontSize: 12,
                  }}
                >
                  <span
                    className={isWaitingDelegation ? "nous-plan-delegation-accent" : undefined}
                    style={{
                      fontWeight: isRunning || isWaitingDelegation || isWaitingWakeup || isError ? 600 : 550,
                      color: isWaitingDelegation
                        ? undefined
                        : isWaitingWakeup
                          ? "var(--accent-info)"
                          : isRunning
                            ? "var(--text-primary)"
                            : isError
                              ? "var(--status-danger)"
                              : "var(--text-secondary)",
                      flexShrink: 0,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {headerState.label}
                  </span>
                  {headerState.stepText && headerState.stepPrefix && (
                    <span
                      style={{
                        color:
                          isRunning || isWaitingDelegation
                            ? "var(--text-secondary)"
                            : "var(--text-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                      title={headerState.stepText}
                    >
                      {headerState.stepPrefix}
                      {headerState.stepText}
                    </span>
                  )}
                  {isWaitingWakeup && extraCount > 1 && (
                    <span className="ui-badge ui-badge-info mono" style={{ flexShrink: 0, fontSize: 10 }}>
                      共 {extraCount} 项
                    </span>
                  )}
                </span>
              )}
            </button>

            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {isWaitingDelegation && onOpenCollaborationInspector && (
                <button
                  type="button"
                  data-testid="planbar-open-collab-btn"
                  className="ui-btn ui-btn-xs"
                  onClick={() => onOpenCollaborationInspector()}
                  style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                >
                  <Sparkles size={10} />
                  <span>查看协作</span>
                </button>
              )}
              {isWaitingWakeup && onTriggerWakeupNow && (
                <button
                  type="button"
                  data-testid="planbar-trigger-wakeup-btn"
                  className="ui-btn ui-btn-xs"
                  disabled={wakeupActionBusy}
                  onClick={() => void onTriggerWakeupNow()}
                  style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                >
                  <Play size={10} />
                  <span>立即唤醒</span>
                </button>
              )}
              {isWaitingWakeup && onCancelWakeup && (
                <button
                  type="button"
                  data-testid="planbar-cancel-wakeup-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  disabled={wakeupActionBusy}
                  onClick={() => void onCancelWakeup()}
                  style={{ height: 22, padding: "0 7px", fontSize: 11, color: "var(--text-muted)" }}
                >
                  <X size={11} />
                  <span>取消唤醒</span>
                </button>
              )}
              {!(summary.isIdleComplete && !isWaitingDelegation && !isWaitingWakeup) && (
                <div className="nous-plan-progress-track" aria-hidden="true">
                  <div
                    className="nous-plan-progress-fill"
                    style={{
                      width: `${summary.pct}%`,
                      background: isWaitingDelegation
                        ? "#8b5cf6"
                        : isWaitingWakeup
                          ? "#0ea5e9"
                          : summary.allCompleted
                            ? "var(--status-ok)"
                            : isRunning
                              ? "var(--accent-primary)"
                              : isError
                                ? "var(--status-danger)"
                                : "var(--text-muted)",
                    }}
                  />
                </div>
              )}
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                style={{
                  border: "none",
                  background: "transparent",
                  padding: 0,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  fontSize: 11,
                  color: "var(--text-muted)",
                }}
              >
                <span>{isCompactCompletePill ? "· 展开" : expanded ? "收起" : "展开"}</span>
                {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            </div>
          </div>

          {expanded && (
            <div className="nous-plan-bar-body">
          {summary.priorCompleted > 0 && (
            <div
              data-testid="planbar-prior-summary"
              style={{
                padding: "6px 12px",
                borderBottom: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                fontSize: 11.5,
                color: "var(--text-muted)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 550 }}>
                <CheckCircle2 size={12} style={{ color: "var(--status-ok)", flexShrink: 0 }} />
                <span>
                  前序章节已完成 {summary.priorCompleted} 步（总进度 {summary.completed}/{summary.total}）
                </span>
              </div>
              {summary.priorCompletedSummaries.length > 0 && (
                <div
                  style={{
                    paddingLeft: 18,
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    fontSize: 11,
                  }}
                >
                  {summary.priorCompletedSummaries.slice(-5).map((item, idx) => (
                    <span
                      key={`prior_${idx}`}
                      style={{
                        textDecoration: "line-through",
                        opacity: 0.85,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={item}
                    >
                      {item}
                    </span>
                  ))}
                  {summary.priorCompletedSummaries.length > 5 && (
                    <span style={{ opacity: 0.7 }}>
                      …以及更早完成的 {summary.priorCompletedSummaries.length - 5} 步
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {hasRawMarkdown && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "4px 12px 6px",
                borderBottom: "1px solid var(--border-hairline)",
                fontSize: 11,
                color: "var(--text-muted)",
              }}
            >
              <span style={{ fontVariantNumeric: "tabular-nums" }}>
                共 {summary.total} 步 · 已完成 {summary.completed} 步
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setShowMarkdown((v) => !v)}
              >
                {showMarkdown ? <ListChecks size={11} /> : <FileText size={11} />}
                <span>{showMarkdown ? "步骤清单" : "Markdown 原文"}</span>
              </button>
            </div>
          )}

          {showMarkdown && hasRawMarkdown ? (
            <pre
              className="mono"
              style={{
                margin: 0,
                padding: "8px 12px",
                fontSize: 12,
                lineHeight: 1.55,
                color: "var(--text-secondary)",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
              }}
            >
              {plan.markdown}
            </pre>
          ) : (
            <ul
              style={{
                listStyle: "none",
                margin: 0,
                padding: "6px 12px 8px",
                display: "flex",
                flexDirection: "column",
                gap: 5,
              }}
            >
              {plan.entries.map((entry, idx) => {
                const isDone = entry.status === "completed";
                const isActive = entry.status === "in_progress";
                const isActivelyRunning = isActive && isRunning;
                const text =
                  isActivelyRunning && entry.activeForm?.trim()
                    ? entry.activeForm.trim()
                    : entry.content;

                return (
                  <li
                    key={`${idx}_${entry.content.slice(0, 24)}`}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 7,
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <span style={{ marginTop: 2, flexShrink: 0, display: "inline-flex" }}>
                      {isDone ? (
                        <CheckCircle2 size={13} style={{ color: "var(--status-ok)" }} />
                      ) : isActivelyRunning ? (
                        <Loader2
                          size={13}
                          className="animate-spin"
                          style={{ color: "var(--accent-primary)" }}
                        />
                      ) : isActive && isWaitingDelegation ? (
                        <Loader2
                          size={13}
                          className="animate-spin nous-plan-delegation-accent"
                        />
                      ) : isActive && isError ? (
                        <Circle size={13} style={{ color: "var(--status-danger)" }} />
                      ) : isActive ? (
                        <Circle size={13} style={{ color: "var(--text-muted)" }} />
                      ) : (
                        <Circle size={13} style={{ color: "var(--text-faint)" }} />
                      )}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        color: isDone
                          ? "var(--text-muted)"
                          : isActive
                            ? "var(--text-primary)"
                            : "var(--text-secondary)",
                        fontWeight: isActive ? 550 : 400,
                        textDecoration: isDone ? "line-through" : "none",
                        wordBreak: "break-word",
                      }}
                    >
                      {text}
                    </span>
                    {entry.priority === "high" && !isDone && (
                      <span className="ui-badge ui-badge-warn" style={{ flexShrink: 0 }}>
                        高优
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
