import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Globe, Loader2, Sparkles } from "lucide-react";
import {
  fetchSessionExternalDelegations,
  type ExternalDelegationRecord,
  type PendingAsyncContinuation,
  type SessionSummary,
} from "../../lib/api.js";
import {
  doesExternalDelegationEventMatchSession,
  EXTERNAL_DELEGATION_UPDATED_EVENT,
  formatFederationElapsed,
  isActiveExternalDelegationStatus,
  upsertExternalDelegationRecord,
  type ExternalDelegationUpdatedEventDetail,
} from "./federation-events.js";

export interface FederationLiveProgressBarProps {
  hubUrl: string;
  session: SessionSummary;
  activeStreamSessionId?: string;
  rolloverSegmentIds?: readonly string[];
  reconnectTick?: number;
  /** Optional preloaded delegations (useful for hydrated views and unit tests). */
  initialDelegations?: readonly ExternalDelegationRecord[];
  /** Optional session pendingAsyncContinuation hint (e.g. from GET /api/v1/sessions/:id). */
  pendingAsyncContinuation?: PendingAsyncContinuation | null;
  /** Optional fixed wall-clock timestamp for deterministic test rendering. */
  nowMs?: number;
  /** Opens/focuses the Inspector Collaboration/Delegation view. */
  onOpenCollaborationInspector?: () => void;
}

function truncateProgressSummary(raw: string | null | undefined, maxChars = 120): string {
  if (!raw) return "";
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1)}…`;
}

/**
 * Compact, live-updating Cross-Hub Federation Progress Bar rendered directly above the composer
 * whenever 1+ external delegations are actively running on the current session (or when
 * `pendingAsyncContinuation.reason === "active_external_delegation"`).
 */
export const FederationLiveProgressBar = memo(function FederationLiveProgressBar({
  hubUrl,
  session,
  activeStreamSessionId,
  rolloverSegmentIds,
  reconnectTick = 0,
  initialDelegations,
  pendingAsyncContinuation,
  nowMs,
  onOpenCollaborationInspector,
}: FederationLiveProgressBarProps) {
  const effectiveSessionId = activeStreamSessionId || session.id;
  const effectiveContinuation = pendingAsyncContinuation ?? session.pendingAsyncContinuation ?? null;
  const hasContinuationHint =
    Boolean(effectiveContinuation?.waiting) &&
    effectiveContinuation?.reason === "active_external_delegation";

  const [delegations, setDelegations] = useState<ExternalDelegationRecord[]>(() =>
    initialDelegations ? [...initialDelegations] : [],
  );
  const [continuationClearedByLiveEvent, setContinuationClearedByLiveEvent] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [tickNow, setTickNow] = useState(() => nowMs ?? Date.now());
  const mountedAtRef = useRef<number>(Date.now());

  const sessionIdSet = useMemo(() => {
    const set = new Set<string>([session.id]);
    if (activeStreamSessionId) set.add(activeStreamSessionId);
    if (rolloverSegmentIds) {
      for (const id of rolloverSegmentIds) {
        if (id) set.add(id);
      }
    }
    return set;
  }, [session.id, activeStreamSessionId, rolloverSegmentIds]);

  // Sync external preloaded prop changes & reset ephemeral state on session switch
  useEffect(() => {
    setDelegations(initialDelegations ? [...initialDelegations] : []);
    setContinuationClearedByLiveEvent(false);
    setExpanded(false);
    mountedAtRef.current = Date.now();
  }, [effectiveSessionId, initialDelegations]);

  useEffect(() => {
    if (hasContinuationHint) {
      setContinuationClearedByLiveEvent(false);
    }
  }, [hasContinuationHint]);

  const loadExternalDelegations = useCallback(
    async (signal?: AbortSignal) => {
      if (!hubUrl || !effectiveSessionId) return;
      try {
        const res = await fetchSessionExternalDelegations(hubUrl, effectiveSessionId, {
          scope: "subtree",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        const list = Array.isArray(res?.externalDelegations) ? res.externalDelegations : [];
        setDelegations(list);
        if (list.length > 0 && !list.some((d) => isActiveExternalDelegationStatus(d.status))) {
          setContinuationClearedByLiveEvent(true);
        }
      } catch {
        // Ignore transient network/404 errors cleanly; live WS events still update state
      }
    },
    [hubUrl, effectiveSessionId],
  );

  // Initial & reconnect hydration from Hub's local SQLite external-delegations table
  useEffect(() => {
    if (!hubUrl || !effectiveSessionId) return;
    const ctrl = new AbortController();
    void loadExternalDelegations(ctrl.signal);
    return () => ctrl.abort();
  }, [
    hubUrl,
    effectiveSessionId,
    reconnectTick,
    hasContinuationHint,
    session.derivedState,
    session.activeDelegationsCount,
    loadExternalDelegations,
  ]);

  // Live updates via `external_delegation_updated` WS events
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onExternalDelegationUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<ExternalDelegationUpdatedEventDetail>).detail;
      if (!detail) return;
      if (!doesExternalDelegationEventMatchSession(detail, sessionIdSet)) {
        return;
      }

      if (detail.delegation) {
        const incoming = detail.delegation;
        setDelegations((prev) => {
          const next = upsertExternalDelegationRecord(prev, incoming);
          const stillActive = next.some((d) => isActiveExternalDelegationStatus(d.status));
          if (!stillActive) {
            setContinuationClearedByLiveEvent(true);
          } else {
            setContinuationClearedByLiveEvent(false);
          }
          return next;
        });
        return;
      }

      const isDirectParentEvent =
        (typeof detail.activeParentSessionId === "string" &&
          sessionIdSet.has(detail.activeParentSessionId)) ||
        (typeof detail.parentSessionId === "string" && sessionIdSet.has(detail.parentSessionId));
      if (detail.parentActiveDelegationsCount === 0 && isDirectParentEvent) {
        setContinuationClearedByLiveEvent(true);
      }
      void loadExternalDelegations();
    };

    window.addEventListener(EXTERNAL_DELEGATION_UPDATED_EVENT, onExternalDelegationUpdated);
    return () => {
      window.removeEventListener(EXTERNAL_DELEGATION_UPDATED_EVENT, onExternalDelegationUpdated);
    };
  }, [sessionIdSet, loadExternalDelegations]);

  const activeDelegations = useMemo(
    () =>
      delegations
        .filter((d) => isActiveExternalDelegationStatus(d.status))
        .sort((a, b) => a.createdAt - b.createdAt),
    [delegations],
  );

  const showContinuationFallback =
    activeDelegations.length === 0 && hasContinuationHint && !continuationClearedByLiveEvent;
  const isVisible = activeDelegations.length > 0 || showContinuationFallback;

  // Tick elapsed duration every second ONLY while visible (and not overridden by fixed `nowMs`)
  useEffect(() => {
    if (nowMs !== undefined) {
      setTickNow(nowMs);
      return;
    }
    if (!isVisible) return;
    setTickNow(Date.now());
    const timer = window.setInterval(() => {
      setTickNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isVisible, nowMs]);

  if (!isVisible) return null;

  const effectiveNow = nowMs ?? tickNow;
  const isBatch = activeDelegations.length > 1;
  const fallbackCount =
    typeof session.activeDelegationsCount === "number" && session.activeDelegationsCount > 0
      ? Math.trunc(session.activeDelegationsCount)
      : 1;
  const displayCount = activeDelegations.length > 0 ? activeDelegations.length : fallbackCount;

  const totalSteps = activeDelegations.reduce((sum, d) => sum + (d.stepCount || 0), 0);
  const earliestCreatedAt =
    activeDelegations.length > 0
      ? activeDelegations[0]!.createdAt
      : session.updatedAt > 0
        ? session.updatedAt
        : mountedAtRef.current;

  const primary = activeDelegations[0] ?? null;
  const mostRecentlyUpdated =
    activeDelegations.length > 0
      ? activeDelegations.reduce((latest, cur) =>
          cur.updatedAt >= latest.updatedAt ? cur : latest,
        )
      : null;

  const latestSummaryText = primary
    ? truncateProgressSummary(
        isBatch ? mostRecentlyUpdated?.summary || mostRecentlyUpdated?.title : primary.summary,
        120,
      )
    : "";

  const fallbackTargetText =
    Array.isArray(session.activeDelegationTargets) && session.activeDelegationTargets.length > 0
      ? session.activeDelegationTargets.slice(0, 2).join("、")
      : "跨 Hub 联邦委派";

  return (
    <div className="nous-plan-tray-wrap">
      <div className="nous-plan-tray-inner">
        <div
          className="nous-federation-live-bar"
          data-testid="federation-live-progress-bar"
          data-active-count={String(displayCount)}
          data-batch={isBatch ? "true" : "false"}
          data-expanded={isBatch && expanded ? "true" : "false"}
        >
          <div className="nous-federation-live-header">
            <div className="nous-federation-live-main">
              <Loader2
                size={13.5}
                className="nous-spin nous-federation-accent"
                style={{ flexShrink: 0 }}
                aria-hidden="true"
              />
              <Globe
                size={12.5}
                className="nous-federation-accent"
                style={{ flexShrink: 0 }}
                aria-hidden="true"
              />

              {isBatch ? (
                <>
                  <span
                    className="nous-federation-badge nous-federation-accent"
                    data-testid="federation-bar-count"
                  >
                    {`${activeDelegations.length} running`}
                  </span>
                  <span className="nous-federation-steps mono" data-testid="federation-bar-steps">
                    {`${totalSteps} steps`}
                  </span>
                  {latestSummaryText && (
                    <span
                      className="nous-federation-summary"
                      data-testid="federation-bar-summary"
                      title={
                        mostRecentlyUpdated?.summary ||
                        mostRecentlyUpdated?.title ||
                        latestSummaryText
                      }
                    >
                      {mostRecentlyUpdated
                        ? `${mostRecentlyUpdated.targetBotName}: ${latestSummaryText}`
                        : latestSummaryText}
                    </span>
                  )}
                </>
              ) : primary ? (
                <>
                  <span
                    className="nous-federation-target"
                    data-testid="federation-bar-target"
                    title={`${primary.targetHubLabel} / ${primary.targetBotName}`}
                  >
                    {`${primary.targetHubLabel} · ${primary.targetBotName}`}
                  </span>
                  <span
                    className="nous-federation-title"
                    data-testid="federation-bar-title"
                    title={primary.title}
                  >
                    {primary.title}
                  </span>
                  <span className="nous-federation-steps mono" data-testid="federation-bar-steps">
                    {`${primary.stepCount} steps`}
                  </span>
                  {latestSummaryText && (
                    <span
                      className="nous-federation-summary"
                      data-testid="federation-bar-summary"
                      title={primary.summary ?? latestSummaryText}
                    >
                      {latestSummaryText}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span
                    className="nous-federation-badge nous-federation-accent"
                    data-testid="federation-bar-count"
                  >
                    {`${displayCount} running`}
                  </span>
                  <span className="nous-federation-target" data-testid="federation-bar-target">
                    {fallbackTargetText}
                  </span>
                  <span className="nous-federation-summary" data-testid="federation-bar-summary">
                    正在同步远端进度…
                  </span>
                </>
              )}
            </div>

            <div className="nous-federation-live-actions">
              <span
                className="nous-federation-elapsed mono"
                data-testid="federation-bar-elapsed"
                title="已运行耗时"
              >
                {formatFederationElapsed(effectiveNow - earliestCreatedAt)}
              </span>

              {isBatch && (
                <button
                  type="button"
                  data-testid="federation-bar-toggle-btn"
                  aria-expanded={expanded}
                  aria-label={expanded ? "收起联邦委派列表" : "展开联邦委派列表"}
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setExpanded((v) => !v)}
                  style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                >
                  {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>
              )}

              {onOpenCollaborationInspector && (
                <button
                  type="button"
                  data-testid="federation-bar-inspect-btn"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  onClick={() => onOpenCollaborationInspector()}
                  style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                  title="打开检视器中的协作/委派视图"
                >
                  <Sparkles size={10.5} />
                  <span>查看协作</span>
                </button>
              )}
            </div>
          </div>

          {isBatch && expanded && (
            <div className="nous-federation-rows" data-testid="federation-bar-rows">
              {activeDelegations.map((d) => {
                const rowSummary = truncateProgressSummary(d.summary, 100);
                return (
                  <div
                    key={d.id}
                    className="nous-federation-row"
                    data-testid="federation-bar-row"
                    data-delegation-id={d.id}
                    data-status={d.status}
                  >
                    <span
                      className={`nous-federation-status-dot ${d.status === "pending" ? "is-pending" : "is-running"}`}
                      aria-hidden="true"
                    />
                    <span
                      className="nous-federation-row-target"
                      title={`${d.targetHubLabel} / ${d.targetBotName}`}
                    >
                      {`${d.targetHubLabel} · ${d.targetBotName}`}
                    </span>
                    <span className="nous-federation-row-title" title={d.title}>
                      {d.title}
                    </span>
                    {rowSummary && (
                      <span className="nous-federation-row-summary" title={d.summary ?? rowSummary}>
                        {rowSummary}
                      </span>
                    )}
                    <span className="nous-federation-steps mono">{`${d.stepCount} steps`}</span>
                    <span className="nous-federation-elapsed mono">
                      {formatFederationElapsed(effectiveNow - d.createdAt)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
