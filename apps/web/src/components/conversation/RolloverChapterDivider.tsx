import { useState } from "react";
import { CheckCircle2, ListChecks, Sparkles, Wrench, Zap } from "lucide-react";
import {
  getSessionDisplayTitle,
  type BotSummary,
  type RolloverChainGeneration,
  type SessionPlanSnapshot,
  type SessionSummary,
  type TokenQuadrant,
} from "../../lib/api.js";
import { computeCacheHitPercent, getSessionStatusMeta, type ConversationTurn } from "../../lib/chat-stream.js";
import { formatTokenCompact } from "../../lib/rollover-chains.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import { formatShortHM, shortSessionTag } from "./helpers.js";

export interface RolloverPlanProgressSummary {
  completed: number;
  total: number;
  summaries?: string[];
}

export interface RolloverDelegationSummary {
  sessionId: string;
  botId: string;
  botName?: string;
  title: string;
  status: string;
  turnCount?: number;
}

export interface RolloverPriorMetrics {
  turnCount?: number;
  stepCount?: number;
  toolCount?: number;
  tokens?: TokenQuadrant;
}

export interface RolloverContinuitySummaryModel {
  planProgressLabel: string | null;
  planPct: number;
  turnToolLabel: string | null;
  delegationLabel: string | null;
  completedDelegations: number;
  totalDelegations: number;
  compactPillParts: string[];
}

/**
 * Extracts prior segment plan progress (`completed / total` + completed step summaries)
 * from the predecessor segment's `latestPlan` or fallback successor `priorCompletedCount`.
 */
export function extractPriorPlanProgress(opts: {
  priorSegmentPlan?: SessionPlanSnapshot | null;
  successorSegmentPlan?: SessionPlanSnapshot | null;
}): RolloverPlanProgressSummary | null {
  const prevPlan = opts.priorSegmentPlan;
  if (prevPlan && Array.isArray(prevPlan.entries) && prevPlan.entries.length > 0) {
    const priorBase =
      typeof prevPlan.priorCompletedCount === "number" && prevPlan.priorCompletedCount > 0
        ? Math.trunc(prevPlan.priorCompletedCount)
        : 0;
    const completedEntries = prevPlan.entries.filter((e) => e.status === "completed");
    const completed = completedEntries.length + priorBase;
    const total = prevPlan.entries.length + priorBase;
    const summaries = [
      ...(Array.isArray(prevPlan.priorCompletedSummaries) ? prevPlan.priorCompletedSummaries : []),
      ...completedEntries.map((e) => e.content),
    ].filter(Boolean);
    return {
      completed,
      total,
      ...(summaries.length > 0 ? { summaries } : {}),
    };
  }

  const nextPlan = opts.successorSegmentPlan;
  if (
    nextPlan &&
    typeof nextPlan.priorCompletedCount === "number" &&
    nextPlan.priorCompletedCount > 0
  ) {
    const priorCompleted = Math.trunc(nextPlan.priorCompletedCount);
    const total = priorCompleted + (Array.isArray(nextPlan.entries) ? nextPlan.entries.length : 0);
    const summaries = Array.isArray(nextPlan.priorCompletedSummaries)
      ? nextPlan.priorCompletedSummaries.filter(Boolean)
      : [];
    return {
      completed: priorCompleted,
      total,
      ...(summaries.length > 0 ? { summaries } : {}),
    };
  }

  return null;
}

/**
 * Filters delegated child sessions spawned during predecessor segment `fromSessionId`.
 */
export function collectPriorSegmentDelegations(opts: {
  fromSessionId: string;
  childSessions: readonly SessionSummary[];
  extraDelegations?: readonly SessionSummary[];
  resolveBotName?: (botId: string) => string | undefined;
  resolveTitle?: (child: SessionSummary, botName?: string) => string;
}): RolloverDelegationSummary[] {
  const seen = new Set<string>();
  const out: RolloverDelegationSummary[] = [];

  const pushChild = (child: SessionSummary) => {
    if (!child.id || seen.has(child.id)) return;
    if (child.edgeKind === "rollover" || child.edgeKind === "fork") return;
    seen.add(child.id);
    const botName = opts.resolveBotName?.(child.botId);
    const title =
      opts.resolveTitle?.(child, botName) ||
      child.title?.trim() ||
      child.firstUserPreview?.trim() ||
      shortSessionTag(child.id);
    out.push({
      sessionId: child.id,
      botId: child.botId,
      ...(botName ? { botName } : {}),
      title,
      status: child.status,
      turnCount: child.turnCount,
    });
  };

  for (const child of opts.childSessions) {
    if (child.parentSessionId === opts.fromSessionId) {
      pushChild(child);
    }
  }
  for (const child of opts.extraDelegations ?? []) {
    pushChild(child);
  }
  return out;
}

/**
 * Builds concise, consistent summary labels for `<RolloverChapterDivider />` pill and expanded card.
 */
export function buildRolloverContinuitySummary(opts: {
  priorPlanProgress?: RolloverPlanProgressSummary | null;
  priorMetrics?: RolloverPriorMetrics | null;
  priorDelegations?: readonly RolloverDelegationSummary[];
}): RolloverContinuitySummaryModel {
  const plan = opts.priorPlanProgress;
  const planProgressLabel =
    plan && plan.total > 0 ? `前序进度 ${plan.completed}/${plan.total} 步` : null;
  const planPct = plan && plan.total > 0 ? Math.min(100, Math.round((plan.completed / plan.total) * 100)) : 0;

  const metricParts: string[] = [];
  if (typeof opts.priorMetrics?.turnCount === "number" && opts.priorMetrics.turnCount > 0) {
    metricParts.push(`${opts.priorMetrics.turnCount} 轮`);
  }
  const effectiveToolCount =
    typeof opts.priorMetrics?.toolCount === "number" && opts.priorMetrics.toolCount > 0
      ? opts.priorMetrics.toolCount
      : undefined;
  if (effectiveToolCount !== undefined) {
    metricParts.push(`${effectiveToolCount} 次工具`);
  } else if (typeof opts.priorMetrics?.stepCount === "number" && opts.priorMetrics.stepCount > 0) {
    metricParts.push(`${opts.priorMetrics.stepCount} 步`);
  }
  const turnToolLabel = metricParts.length > 0 ? metricParts.join(" · ") : null;

  const delegations = opts.priorDelegations ?? [];
  const totalDelegations = delegations.length;
  const completedDelegations = delegations.filter(
    (d) => d.status === "idle" || d.status === "closed",
  ).length;
  const delegationLabel =
    totalDelegations > 0
      ? `委派 ${completedDelegations}/${totalDelegations}`
      : null;

  const compactPillParts: string[] = [];
  if (planProgressLabel) compactPillParts.push(planProgressLabel);
  if (turnToolLabel) compactPillParts.push(turnToolLabel);
  if (delegationLabel) compactPillParts.push(delegationLabel);

  return {
    planProgressLabel,
    planPct,
    turnToolLabel,
    delegationLabel,
    completedDelegations,
    totalDelegations,
    compactPillParts,
  };
}

/**
 * Enriches base rollover divider metadata with predecessor segment plan progress,
 * prior tool invocation count, and delegated child sessions spawned in that segment.
 */
export function enrichRolloverDividerMeta<
  TBase extends {
    fromSessionId: string;
    toSessionId: string;
    priorMetrics?: RolloverPriorMetrics | null;
  },
>(opts: {
  base: TBase;
  fromGen: Pick<RolloverChainGeneration, "sessionId">;
  toSessionId: string;
  segmentById: ReadonlyMap<string, SessionSummary>;
  priorTimelineBySessionId: ReadonlyMap<string, { turns: readonly ConversationTurn[] }>;
  delegationChildSessions: readonly SessionSummary[];
  botById: ReadonlyMap<string, BotSummary>;
  onOpenChildSession?: (childSessionId: string, focusBotId?: string) => void;
}): TBase & {
  priorMetrics?: RolloverPriorMetrics | null;
  priorPlanProgress: RolloverPlanProgressSummary | null;
  priorDelegations: RolloverDelegationSummary[];
  onOpenChildSession?: (childSessionId: string, focusBotId?: string) => void;
} {
  const fromSeg = opts.segmentById.get(opts.fromGen.sessionId);
  const toSeg = opts.segmentById.get(opts.toSessionId);
  const loadedTimeline = opts.priorTimelineBySessionId.get(opts.fromGen.sessionId);
  const loadedToolCount = loadedTimeline
    ? loadedTimeline.turns.reduce((sum, t) => sum + t.tools.length, 0)
    : 0;
  const loadedDelegations = loadedTimeline
    ? loadedTimeline.turns.flatMap((t) => t.delegations)
    : [];

  const priorPlanProgress = extractPriorPlanProgress({
    priorSegmentPlan: fromSeg?.latestPlan ?? null,
    successorSegmentPlan: toSeg?.latestPlan ?? null,
  });

  const priorDelegations = collectPriorSegmentDelegations({
    fromSessionId: opts.fromGen.sessionId,
    childSessions: opts.delegationChildSessions,
    extraDelegations: loadedDelegations,
    resolveBotName: (botId) => opts.botById.get(botId)?.name,
    resolveTitle: (child, childBotName) => getSessionDisplayTitle(child, childBotName),
  });

  return {
    ...opts.base,
    priorMetrics: opts.base.priorMetrics
      ? {
          ...opts.base.priorMetrics,
          ...(loadedToolCount > 0 ? { toolCount: loadedToolCount } : {}),
        }
      : loadedToolCount > 0
        ? { toolCount: loadedToolCount }
        : null,
    priorPlanProgress,
    priorDelegations,
    ...(opts.onOpenChildSession ? { onOpenChildSession: opts.onOpenChildSession } : {}),
  };
}

export interface RolloverChapterDividerProps {
  fromSessionId: string;
  toSessionId: string;
  toGenerationIndex: number;
  timestamp?: number | null;
  isJustNow?: boolean;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  priorMetrics?: RolloverPriorMetrics | null;
  priorPlanProgress?: RolloverPlanProgressSummary | null;
  priorDelegations?: RolloverDelegationSummary[];
  defaultOpen?: boolean;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  linkContext?: ActiveLinkContext;
  onOpenChildSession?: (childSessionId: string, focusBotId?: string) => void;
}

export function RolloverChapterDivider({
  fromSessionId,
  toSessionId,
  toGenerationIndex,
  timestamp,
  isJustNow = false,
  rolloverReason,
  continuityBrief,
  priorMetrics,
  priorPlanProgress = null,
  priorDelegations = [],
  defaultOpen = false,
  theme,
  onOpenFile,
  linkContext,
  onOpenChildSession,
}: RolloverChapterDividerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const clockLabel = formatShortHM(timestamp);
  const fromShort = shortSessionTag(fromSessionId);
  const toShort = shortSessionTag(toSessionId);
  const cacheHitPct = priorMetrics?.tokens
    ? computeCacheHitPercent(priorMetrics.tokens.grossInput, priorMetrics.tokens.cachedInput)
    : 0;
  const continuity = buildRolloverContinuitySummary({
    priorPlanProgress,
    priorMetrics,
    priorDelegations,
  });

  return (
    <div style={{ width: "100%" }} data-testid="rollover-chapter-divider">
      <div className="nous-rollover-divider">
        <button
          type="button"
          className="nous-rollover-divider-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={`滚新交接 (${fromSessionId} → ${toSessionId}) · 点击展开/收起交接简报`}
          style={{
            maxWidth: "min(100%, 740px)",
            flexWrap: "wrap",
            justifyContent: "center",
          }}
        >
          <Zap size={12} style={{ color: "var(--status-warn)", flexShrink: 0 }} />
          <span>
            {isJustNow
              ? `刚刚 · 已自动滚新开启 Gen#${toGenerationIndex}`
              : `${clockLabel ? `${clockLabel} ` : ""}已滚新至 Gen#${toGenerationIndex}`}
          </span>
          <span className="mono" style={{ opacity: 0.78 }}>
            ({fromShort} → {toShort})
          </span>
          {continuity.compactPillParts.length > 0 && (
            <span
              data-testid="rollover-continuity-pill"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "1px 7px",
                borderRadius: 999,
                background: "var(--bg-surface)",
                border: "1px solid var(--border-hairline)",
                color: "var(--text-primary)",
                fontSize: 11,
                fontWeight: 500,
              }}
            >
              <span>{continuity.compactPillParts.join(" · ")}</span>
            </span>
          )}
          <span style={{ color: "var(--accent-primary)", fontWeight: 600 }}>
            · {open ? "收起交接简报 ▲" : "查看交接简报 ▼"}
          </span>
        </button>
      </div>

      {open && (
        <div className="nous-rollover-brief-card" data-testid="rollover-brief-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontWeight: 600,
                fontSize: 12,
                color: "var(--text-primary)",
              }}
            >
              <Zap size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
              <span>滚新交接简报 (Continuity Brief)</span>
            </span>
            {rolloverReason && (
              <span className="ui-badge ui-badge-warn" title={rolloverReason}>
                {rolloverReason}
              </span>
            )}
          </div>

          {/* Continuity Summary: Prior Plan Progress + Turn/Tool/Token Metrics */}
          {(continuity.planProgressLabel || priorMetrics) && (
            <div
              data-testid="rollover-continuity-summary"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                fontSize: 11.5,
                color: "var(--text-secondary)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="ui-badge">前代结算</span>
                {continuity.planProgressLabel && (
                  <span
                    data-testid="rollover-prior-plan-badge"
                    className="ui-badge ui-badge-accent"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    <ListChecks size={11} style={{ flexShrink: 0 }} />
                    <span>{continuity.planProgressLabel}</span>
                  </span>
                )}
                {typeof priorMetrics?.turnCount === "number" && (
                  <span className="mono">{priorMetrics.turnCount} 轮</span>
                )}
                {typeof priorMetrics?.toolCount === "number" && priorMetrics.toolCount > 0 && (
                  <span
                    className="mono"
                    style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
                  >
                    <Wrench size={10} />
                    <span>{priorMetrics.toolCount} 次工具</span>
                  </span>
                )}
                {typeof priorMetrics?.stepCount === "number" && priorMetrics.stepCount > 0 && (
                  <span className="mono">{priorMetrics.stepCount} 步</span>
                )}
                {priorMetrics?.tokens && (
                  <>
                    <span className="mono">毛输入 {formatTokenCompact(priorMetrics.tokens.grossInput)}</span>
                    <span className="mono">净新增 {formatTokenCompact(priorMetrics.tokens.uncachedInput)}</span>
                    <span className="mono">缓存命中 {cacheHitPct}%</span>
                  </>
                )}
              </div>

              {priorPlanProgress?.summaries && priorPlanProgress.summaries.length > 0 && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                    padding: "6px 8px",
                    borderRadius: 7,
                    background: "var(--bg-surface)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  {priorPlanProgress.summaries.slice(0, 6).map((stepTitle, idx) => (
                    <div
                      key={`${stepTitle}_${idx}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11.5,
                        color: "var(--text-secondary)",
                      }}
                    >
                      <CheckCircle2 size={11} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {stepTitle}
                      </span>
                    </div>
                  ))}
                  {priorPlanProgress.summaries.length > 6 && (
                    <div style={{ fontSize: 11, color: "var(--text-muted)", paddingLeft: 17 }}>
                      … 其余 {priorPlanProgress.summaries.length - 6} 项已完成
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Delegated Child Sessions spawned in the predecessor segment */}
          {priorDelegations.length > 0 && (
            <div
              data-testid="rollover-prior-delegations"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 5,
                padding: "7px 9px",
                borderRadius: 8,
                background: "var(--bg-surface)",
                border: "1px solid var(--border-hairline)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 11.5,
                  fontWeight: 600,
                  color: "var(--text-primary)",
                }}
              >
                <Sparkles size={11} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <span>
                  前序委派子任务（{continuity.completedDelegations}/{continuity.totalDelegations} 已完成）
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {priorDelegations.map((child) => {
                  const meta = getSessionStatusMeta(child.status);
                  const chipBody = (
                    <>
                      <span className={`status-dot ${meta.dotClass}`} />
                      <span style={{ fontWeight: 500 }}>{child.botName || child.botId}</span>
                      <span
                        style={{
                          maxWidth: 180,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {child.title}
                      </span>
                      <span className={`ui-badge ${meta.badgeClass}`} style={{ fontSize: 10 }}>
                        {meta.shortLabel}
                      </span>
                    </>
                  );
                  return onOpenChildSession ? (
                    <button
                      key={child.sessionId}
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => onOpenChildSession(child.sessionId, child.botId)}
                      title={`查看子会话：${child.title}`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 8px",
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 7,
                        fontSize: 11.5,
                      }}
                    >
                      {chipBody}
                    </button>
                  ) : (
                    <span
                      key={child.sessionId}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 8px",
                        border: "1px solid var(--border-hairline)",
                        borderRadius: 7,
                        fontSize: 11.5,
                      }}
                    >
                      {chipBody}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 8, fontSize: 12.5 }}>
            {continuityBrief && continuityBrief.trim() ? (
              <MarkdownRenderer
                content={continuityBrief}
                eventId={`rollover_brief_${fromSessionId}_${toSessionId}`}
                theme={theme}
                onFileClick={onOpenFile}
                linkContext={linkContext}
              />
            ) : (
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                该次滚新未记录结构化交接简报正文。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
