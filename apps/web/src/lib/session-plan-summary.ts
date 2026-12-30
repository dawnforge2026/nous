import type { PlanEntry, SessionPlanSnapshot } from "./api.js";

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
