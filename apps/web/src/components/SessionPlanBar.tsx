import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  FileText,
  ListChecks,
  Loader2,
} from "lucide-react";
import type { PlanEntry, SessionPlanSnapshot } from "../lib/api.js";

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
}

/**
 * Computes consistent progress metrics for both `<SessionPlanBar />` above the Composer
 * and compact sidebar/Workstream `2/5` progress badges (PR-B-1).
 */
export function summarizeSessionPlan(
  plan: SessionPlanSnapshot | null | undefined,
  sessionStatus?: string,
): SessionPlanSummary | null {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length === 0) {
    return null;
  }

  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let currentEntry: PlanEntry | null = null;

  for (const entry of plan.entries) {
    if (entry.status === "completed") {
      completed += 1;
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

  const total = plan.entries.length;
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
  };
}

export interface SessionPlanHeaderState {
  mode: "idle_complete" | "completed" | "running" | "incomplete";
  isRunning: boolean;
  label: string;
  stepPrefix: string | null;
  stepText: string;
}

/**
 * Resolves header state and copy for `<SessionPlanBar />`:
 * - Distinguishes active turns (`进行中 {completed}/{total} · 当前：...`) from idle/stopped
 *   sessions with incomplete steps (`未完成 {completed}/{total} · 停在：...`).
 * - When `sessionStatus` is explicitly provided, defers to session lifecycle state rather than
 *   stale `in_progress` plan entries left behind after a turn stops early.
 */
export function resolveSessionPlanHeaderState(
  summary: SessionPlanSummary,
  sessionStatus?: string,
): SessionPlanHeaderState {
  const normalizedStatus = typeof sessionStatus === "string" ? sessionStatus.trim() : "";
  const isRunning = normalizedStatus
    ? normalizedStatus === "running" ||
      normalizedStatus === "checkpointing" ||
      normalizedStatus === "awaiting_approval"
    : summary.inProgress > 0;

  if (summary.isIdleComplete) {
    return {
      mode: "idle_complete",
      isRunning: false,
      label: `已完成 ${summary.completed}/${summary.total}`,
      stepPrefix: null,
      stepText: "",
    };
  }

  if (summary.allCompleted) {
    return {
      mode: "completed",
      isRunning,
      label: `已完成 ${summary.completed}/${summary.total}`,
      stepPrefix: null,
      stepText: "",
    };
  }

  if (isRunning) {
    const stepText = summary.currentEntry
      ? summary.currentEntry.activeForm?.trim() || summary.currentEntry.content
      : "";
    return {
      mode: "running",
      isRunning: true,
      label: `进行中 ${summary.completed}/${summary.total}`,
      stepPrefix: stepText ? "· 当前：" : null,
      stepText,
    };
  }

  const stepText = summary.currentEntry
    ? summary.currentEntry.content?.trim() || summary.currentEntry.activeForm?.trim() || ""
    : "";
  return {
    mode: "incomplete",
    isRunning: false,
    label: `未完成 ${summary.completed}/${summary.total}`,
    stepPrefix: stepText ? "· 停在：" : null,
    stepText,
  };
}

export interface SessionPlanBarProps {
  plan: SessionPlanSnapshot | null | undefined;
  sessionStatus?: string;
  defaultExpanded?: boolean;
}

/**
 * Sticky micro-level task progress bar rendered directly above the Conversation Composer (PR-B-1).
 * - Collapsed default: compact 32px single line with status icon, progress ratio, active step label,
 *   thin progress track, and expand chevron.
 * - Expanded: max-height 220px internally scrolled checklist with status icons, high-priority badges,
 *   and an optional raw Markdown toggle when `plan.markdown` is present.
 */
export function SessionPlanBar({
  plan,
  sessionStatus,
  defaultExpanded = false,
}: SessionPlanBarProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showMarkdown, setShowMarkdown] = useState(false);

  const summary = summarizeSessionPlan(plan, sessionStatus);
  if (!plan || !summary) return null;

  const headerState = resolveSessionPlanHeaderState(summary, sessionStatus);
  const { isRunning } = headerState;
  const hasRawMarkdown = Boolean(plan.markdown && plan.markdown.trim().length > 0);

  return (
    <div
      className="nous-plan-bar"
      data-testid="session-plan-bar"
      data-expanded={expanded ? "true" : "false"}
      data-complete={summary.isIdleComplete ? "true" : "false"}
      data-state={headerState.mode}
    >
      <button
        type="button"
        className="nous-plan-bar-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            minWidth: 0,
            flex: 1,
          }}
        >
          {summary.allCompleted ? (
            <CheckCircle2 size={14} style={{ color: "var(--status-ok)", flexShrink: 0 }} />
          ) : isRunning ? (
            <Loader2
              size={14}
              className="animate-spin"
              style={{ color: "var(--accent-primary)", flexShrink: 0 }}
            />
          ) : (
            <ListChecks size={14} style={{ color: "var(--status-warn)", flexShrink: 0 }} />
          )}

          {headerState.mode === "idle_complete" ? (
            <span
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                fontWeight: 500,
                fontVariantNumeric: "tabular-nums",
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
                style={{
                  fontWeight: 600,
                  color: isRunning ? "var(--text-primary)" : "var(--status-warn)",
                  flexShrink: 0,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {headerState.label}
              </span>
              {headerState.stepText && headerState.stepPrefix && (
                <span
                  style={{
                    color: isRunning ? "var(--text-secondary)" : "var(--text-muted)",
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
            </span>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          {!summary.isIdleComplete && (
            <div className="nous-plan-progress-track" aria-hidden="true">
              <div
                className="nous-plan-progress-fill"
                style={{
                  width: `${summary.pct}%`,
                  background: summary.allCompleted
                    ? "var(--status-ok)"
                    : isRunning
                      ? "var(--accent-primary)"
                      : "var(--status-warn)",
                }}
              />
            </div>
          )}
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            <span>{expanded ? "收起" : "展开"}</span>
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </div>
      </button>

      {expanded && (
        <div className="nous-plan-bar-body">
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
                      ) : isActive ? (
                        <Circle size={13} style={{ color: "var(--status-warn)" }} />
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
  );
}
