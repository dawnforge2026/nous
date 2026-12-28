import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelDelegationBatch,
  fetchSessionDelegationBatches,
  fetchSessionEvents,
  fetchTaskTrace,
  flushDelegationBatch,
  hubFetch,
  type DelegationBatchView,
  type DurableEventRecord,
  type LiveStepUsage,
  type SessionSummary,
  type SubagentSummaryRecord,
  type TaskTraceResponse,
  type TaskTraceSession,
} from "../../lib/api.js";
import { buildConversationTimeline } from "../../lib/chat-stream.js";
import {
  foldRolloverChains,
  mergeLiveStepUsageIntoTrace,
  type TokenMetricMode,
} from "../../lib/rollover-chains.js";
import { useLiveStepUsageMap } from "../../lib/live-stream-store.js";
import {
  CHILD_REFRESH_FALLBACK_COOLDOWN_MS,
  TRACE_REFRESH_THROTTLE_MS,
  extractDelegatedChildIdsFromEvents,
  isAbortError,
  resolveTraceAbortRecovery,
  type InspectorTab,
} from "./helpers.js";

export interface UseInspectorCollaborationParams {
  hubUrl: string;
  activeTab: InspectorTab;
  session: SessionSummary | null;
  childSessions: SessionSummary[];
  activeChildSessionId: string | null;
  onSelectChildSession: (id: string) => void;
  eventTick: number;
  rolloverChainSessionIds?: string[];
  allSessions?: SessionSummary[];
  liveStepUsageBySession?: Record<string, LiveStepUsage>;
  initialFocusBotId?: string | null;
  onClearInitialFocusBotId?: () => void;
  lastEventSessionId?: string | null;
}

export function useInspectorCollaboration({
  hubUrl,
  activeTab,
  session,
  childSessions,
  activeChildSessionId,
  onSelectChildSession,
  eventTick,
  rolloverChainSessionIds,
  allSessions,
  liveStepUsageBySession,
  initialFocusBotId = null,
  onClearInitialFocusBotId,
  lastEventSessionId,
}: UseInspectorCollaborationParams) {
  // Child session delegation aggregation state (PR-C-4)
  const [eventReferencedChildIds, setEventReferencedChildIds] = useState<string[]>([]);
  const [fetchedChildSessionsById, setFetchedChildSessionsById] = useState<
    Record<string, SessionSummary>
  >({});
  const [parentEventsLoading, setParentEventsLoading] = useState(false);
  const parentEventChildIdsCacheRef = useRef<Map<string, string[]>>(new Map());
  const failedChildLookupRef = useRef<Set<string>>(new Set());

  // Active child transcript state
  const [childEvents, setChildEvents] = useState<DurableEventRecord[]>([]);
  const [childSubagentSummaries, setChildSubagentSummaries] = useState<SubagentSummaryRecord[]>([]);
  const [childLoading, setChildLoading] = useState(false);
  const [childRefreshNonce, setChildRefreshNonce] = useState(0);
  const [delegationBatches, setDelegationBatches] = useState<DelegationBatchView[]>([]);
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
  const [batchRefreshNonce, setBatchRefreshNonce] = useState(0);
  const loadedChildIdRef = useRef<string | null>(null);
  const lastChildRefreshAtRef = useRef<number>(0);
  const lastChildRefreshNonceRef = useRef<number>(0);
  const childThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const childAbortRef = useRef<AbortController | null>(null);

  const chainSessionIdList = useMemo(() => {
    if (!session) return [];
    const ids = new Set<string>([session.id]);
    for (const id of rolloverChainSessionIds ?? []) {
      if (id) ids.add(id);
    }
    if (allSessions && allSessions.length > 0) {
      const folded = foldRolloverChains(allSessions);
      const matched = folded.find((chain) => chain.allIds.includes(session.id));
      if (matched) {
        for (const id of matched.allIds) ids.add(id);
      }
    }
    return [...ids];
  }, [session?.id, rolloverChainSessionIds, allSessions]);

  const chainIds = useMemo(() => new Set(chainSessionIdList), [chainSessionIdList]);
  const chainSessionKey = chainSessionIdList.join("|");

  // Throttled pulse when the active parent session (or one of its rollover segments) gets a live event
  const [parentEventPulse, setParentEventPulse] = useState(0);
  const lastParentPulseAtRef = useRef(0);
  const parentPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setEventReferencedChildIds([]);
  }, [session?.id, hubUrl]);

  useEffect(() => {
    if (activeTab !== "child" || !session || !lastEventSessionId || !chainIds.has(lastEventSessionId)) return;
    const now = Date.now();
    const elapsed = now - lastParentPulseAtRef.current;
    if (elapsed >= 2500) {
      lastParentPulseAtRef.current = now;
      setParentEventPulse((p) => p + 1);
    } else if (parentPulseTimerRef.current === null) {
      parentPulseTimerRef.current = setTimeout(() => {
        parentPulseTimerRef.current = null;
        lastParentPulseAtRef.current = Date.now();
        setParentEventPulse((p) => p + 1);
      }, 2500 - elapsed);
    }
  }, [activeTab, session?.id, eventTick, lastEventSessionId, chainIds]);

  useEffect(() => {
    return () => {
      if (parentPulseTimerRef.current !== null) {
        clearTimeout(parentPulseTimerRef.current);
        parentPulseTimerRef.current = null;
      }
    };
  }, [session?.id, activeTab]);

  // Fetch & cache parent session durable events to discover event-referenced childSessionIds
  // Strictly gated to `activeTab === "child"` so Diff/Files/Terminal/Info never trigger 5x concurrent tail=200 bursts (P2)
  useEffect(() => {
    if (!session) {
      setEventReferencedChildIds([]);
      setParentEventsLoading(false);
      return;
    }
    if (activeTab !== "child") {
      setParentEventsLoading(false);
      return;
    }

    const ac = new AbortController();
    const excludeSet = new Set(chainSessionIdList);
    const segmentsToScan = [
      session.id,
      ...chainSessionIdList.filter((id) => id !== session.id).slice(-4),
    ];

    setParentEventsLoading(true);
    void (async () => {
      try {
        const collected = new Set<string>();
        await Promise.all(
          segmentsToScan.map(async (segId) => {
            const isCurrentSegment = segId === session.id;
            const cacheKey = isCurrentSegment
              ? `${hubUrl}|${segId}|t${session.turnCount}|p${parentEventPulse}`
              : `${hubUrl}|${segId}|immutable`;
            const cached = parentEventChildIdsCacheRef.current.get(cacheKey);
            if (cached) {
              for (const cid of cached) {
                if (!excludeSet.has(cid)) collected.add(cid);
              }
              return;
            }
            const res = await fetchSessionEvents(hubUrl, segId, { tail: 200, signal: ac.signal });
            if (ac.signal.aborted) return;
            const extracted = extractDelegatedChildIdsFromEvents(res.events ?? [], excludeSet);
            if (parentEventChildIdsCacheRef.current.size >= 64) {
              const oldestKey = parentEventChildIdsCacheRef.current.keys().next().value;
              if (oldestKey !== undefined) {
                parentEventChildIdsCacheRef.current.delete(oldestKey);
              }
            }
            parentEventChildIdsCacheRef.current.set(cacheKey, extracted);
            for (const cid of extracted) {
              collected.add(cid);
            }
          }),
        );
        if (!ac.signal.aborted) {
          setEventReferencedChildIds([...collected]);
        }
      } catch (err) {
        if (!isAbortError(err) && !ac.signal.aborted) {
          // Keep any previously extracted IDs or empty gracefully
        }
      } finally {
        if (!ac.signal.aborted) {
          setParentEventsLoading(false);
        }
      }
    })();

    return () => {
      ac.abort();
    };
  }, [activeTab, hubUrl, session?.id, session?.turnCount, chainSessionKey, parentEventPulse]);

  // Guard against ghost 404 `/api/v1/sessions/:id` requests:
  // When `allSessions` is already hydrated from Hub, any event-referenced ID absent from
  // `allSessions` / `childSessions` is a pruned/deleted or cross-hub remote session —
  // treat it as an archived/pruned reference without firing 404 fetches!
  // Only fall back to per-session lookup when `allSessions` is not provided AND the ID
  // is confirmed to belong to the local trace (never an external federation remoteSessionId).
  useEffect(() => {
    if (activeTab !== "child" || eventReferencedChildIds.length === 0) return;

    const knownIds = new Set<string>();
    for (const cs of childSessions) knownIds.add(cs.id);
    for (const s of allSessions ?? []) knownIds.add(s.id);
    for (const id of Object.keys(fetchedChildSessionsById)) knownIds.add(id);

    const hasFullSessionCatalog = Array.isArray(allSessions) && allSessions.length > 0;
    if (hasFullSessionCatalog) {
      // Cross-checked against full Hub session catalog: skip missing/deleted IDs to avoid 404 spam
      for (const cid of eventReferencedChildIds) {
        if (!knownIds.has(cid)) {
          failedChildLookupRef.current.add(cid);
        }
      }
      return;
    }

    const traceSessionIds = new Set<string>();
    const remoteSessionIds = new Set<string>();
    if (rawTraceRef.current) {
      for (const b of rawTraceRef.current.bots) {
        for (const s of b.sessions) traceSessionIds.add(s.sessionId);
      }
      for (const ext of rawTraceRef.current.externalDelegations ?? []) {
        if (ext.remoteSessionId) remoteSessionIds.add(ext.remoteSessionId);
      }
    }

    const missing = eventReferencedChildIds.filter(
      (cid) =>
        !knownIds.has(cid) &&
        !failedChildLookupRef.current.has(cid) &&
        !remoteSessionIds.has(cid) &&
        (traceSessionIds.size === 0 || traceSessionIds.has(cid)),
    );
    if (missing.length === 0) return;

    const ac = new AbortController();
    void Promise.all(
      missing.slice(0, 12).map(async (cid) => {
        try {
          const res = await hubFetch<{ session?: SessionSummary }>(
            hubUrl,
            `/api/v1/sessions/${encodeURIComponent(cid)}`,
            { signal: ac.signal },
          );
          if (!ac.signal.aborted && res.session) {
            setFetchedChildSessionsById((prev) =>
              prev[cid]?.updatedAt === res.session!.updatedAt
                ? prev
                : { ...prev, [cid]: res.session! },
            );
          } else if (!ac.signal.aborted) {
            failedChildLookupRef.current.add(cid);
          }
        } catch (err) {
          if (!isAbortError(err) && !ac.signal.aborted) {
            failedChildLookupRef.current.add(cid);
          }
        }
      }),
    );

    return () => {
      ac.abort();
    };
  }, [activeTab, hubUrl, eventReferencedChildIds, childSessions, allSessions, fetchedChildSessionsById]);

  const aggregatedChildSessions = useMemo(() => {
    const byId = new Map<string, SessionSummary>();
    const allById = new Map<string, SessionSummary>();
    for (const s of allSessions ?? []) {
      allById.set(s.id, s);
    }
    const activeLaneId = session?.logicalLaneId?.trim() || null;
    const isSameRolloverChain = (candidate: SessionSummary): boolean =>
      chainIds.has(candidate.id) ||
      candidate.id === session?.rolledOverTo ||
      candidate.edgeKind === "rollover" ||
      Boolean(activeLaneId && candidate.logicalLaneId?.trim() === activeLaneId);

    for (const cid of eventReferencedChildIds) {
      if (chainIds.has(cid)) continue;
      const resolved = allById.get(cid) ?? fetchedChildSessionsById[cid];
      if (resolved && !isSameRolloverChain(resolved)) {
        byId.set(resolved.id, resolved);
      }
    }

    if (session && allSessions) {
      for (const s of allSessions) {
        if (s.parentSessionId && chainIds.has(s.parentSessionId) && !isSameRolloverChain(s)) {
          byId.set(s.id, s);
        }
      }
    }

    for (const cs of childSessions) {
      if (!isSameRolloverChain(cs)) {
        byId.set(cs.id, cs);
      }
    }

    return [...byId.values()].sort(
      (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
    );
  }, [session, childSessions, allSessions, chainIds, eventReferencedChildIds, fetchedChildSessionsById]);

  // =========================================================================
  // 「委派协作」v3 Full-Task-Tree Trace & Live FinOps State (§3)
  // =========================================================================

  const traceRootId = session ? (session.rootSessionId?.trim() || session.id) : null;
  const [rawTrace, setRawTrace] = useState<TaskTraceResponse | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceRefreshing, setTraceRefreshing] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [traceMetric, setTraceMetric] = useState<TokenMetricMode>("gross");
  const [traceRefreshNonce, setTraceRefreshNonce] = useState(0);
  const [selectedTraceBotId, setSelectedTraceBotId] = useState<string | null>(null);
  const [selectedTraceSessionId, setSelectedTraceSessionId] = useState<string | null>(null);

  const loadedTraceRootRef = useRef<string | null>(null);
  const completedTraceRootRef = useRef<string | null>(null);
  const rawTraceRef = useRef<TaskTraceResponse | null>(null);
  rawTraceRef.current = rawTrace;
  const traceAbortRef = useRef<AbortController | null>(null);
  const traceThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTraceFetchAtRef = useRef<number>(0);
  const lastTraceRefreshNonceRef = useRef<number>(0);
  const lastConsumedFocusBotIdRef = useRef<string | null>(null);
  const pendingFocusChildIdRef = useRef<string | null>(null);
  const prevActiveChildPropRef = useRef<string | null>(null);

  useEffect(() => {
    if (loadedTraceRootRef.current === traceRootId) return;
    if (traceThrottleTimerRef.current !== null) {
      clearTimeout(traceThrottleTimerRef.current);
      traceThrottleTimerRef.current = null;
    }
    traceAbortRef.current?.abort();
    traceAbortRef.current = null;
    loadedTraceRootRef.current = null;
    completedTraceRootRef.current = null;
    rawTraceRef.current = null;
    setRawTrace(null);
    setTraceError(null);
    setTraceLoading(false);
    setTraceRefreshing(false);
    setSelectedTraceBotId(null);
    setSelectedTraceSessionId(null);
  }, [traceRootId, hubUrl]);

  const fetchTraceNow = useCallback(
    (rootId: string, opts?: { initial?: boolean }) => {
      traceAbortRef.current?.abort();
      const ac = new AbortController();
      traceAbortRef.current = ac;
      lastTraceFetchAtRef.current = Date.now();
      loadedTraceRootRef.current = rootId;

      if (opts?.initial) {
        setTraceLoading(true);
      } else {
        setTraceRefreshing(true);
      }
      setTraceError(null);

      void fetchTaskTrace(hubUrl, rootId, { signal: ac.signal })
        .then((res) => {
          if (!ac.signal.aborted && loadedTraceRootRef.current === rootId) {
            completedTraceRootRef.current = rootId;
            rawTraceRef.current = res;
            setRawTrace(res);
            setTraceError(null);
          }
        })
        .catch((err) => {
          if (!isAbortError(err) && !ac.signal.aborted && loadedTraceRootRef.current === rootId) {
            setTraceError(err instanceof Error ? err.message : "加载任务协作拓扑失败");
          }
        })
        .finally(() => {
          if (ac.signal.aborted) {
            const hasActiveReplacementFetch =
              traceAbortRef.current !== null && traceAbortRef.current !== ac;
            if (traceAbortRef.current === ac) {
              traceAbortRef.current = null;
            }
            const completedRoot =
              completedTraceRootRef.current === rootId ||
              rawTraceRef.current?.rootSessionId === rootId
                ? rootId
                : null;
            const recovery = resolveTraceAbortRecovery({
              abortedRootId: rootId,
              loadedTraceRoot: loadedTraceRootRef.current,
              completedTraceRoot: completedRoot,
              hasActiveReplacementFetch,
            });
            loadedTraceRootRef.current = recovery.nextLoadedTraceRoot;
            if (recovery.shouldResetLoading) setTraceLoading(false);
            if (recovery.shouldResetRefreshing) setTraceRefreshing(false);
            return;
          }
          if (traceAbortRef.current === ac) {
            traceAbortRef.current = null;
          }
          if (loadedTraceRootRef.current === rootId) {
            setTraceLoading(false);
            setTraceRefreshing(false);
          }
        });
    },
    [hubUrl],
  );

  const traceKnownSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (session?.id) ids.add(session.id);
    if (traceRootId) ids.add(traceRootId);
    for (const id of chainSessionIdList) ids.add(id);
    for (const cs of aggregatedChildSessions) ids.add(cs.id);
    if (rawTrace) {
      for (const b of rawTrace.bots) {
        for (const s of b.sessions) ids.add(s.sessionId);
      }
    }
    return ids;
  }, [session?.id, traceRootId, chainSessionIdList, aggregatedChildSessions, rawTrace]);

  const storeStepUsageBySession = useLiveStepUsageMap(
    activeTab === "child" && liveStepUsageBySession === undefined,
    traceKnownSessionIds,
  );
  const effectiveLiveStepUsageBySession = liveStepUsageBySession ?? storeStepUsageBySession;

  const liveTrace = useMemo(() => {
    if (!rawTrace) return null;
    return mergeLiveStepUsageIntoTrace(rawTrace, effectiveLiveStepUsageBySession);
  }, [rawTrace, effectiveLiveStepUsageBySession]);

  // Cleanup trace request & timer on unmount or leaving child tab (FE-R2-P1-3)
  useEffect(() => {
    const abortAndRecover = () => {
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      const hadInFlight = traceAbortRef.current !== null;
      traceAbortRef.current?.abort();
      traceAbortRef.current = null;
      const targetRoot = loadedTraceRootRef.current ?? traceRootId;
      const completedRoot =
        targetRoot &&
        (completedTraceRootRef.current === targetRoot ||
          rawTraceRef.current?.rootSessionId === targetRoot)
          ? targetRoot
          : null;
      if (hadInFlight || (targetRoot && completedRoot !== targetRoot)) {
        const recovery = resolveTraceAbortRecovery({
          abortedRootId: targetRoot,
          loadedTraceRoot: loadedTraceRootRef.current,
          completedTraceRoot: completedRoot,
          hasActiveReplacementFetch: false,
        });
        loadedTraceRootRef.current = recovery.nextLoadedTraceRoot;
        if (recovery.shouldResetLoading) setTraceLoading(false);
        if (recovery.shouldResetRefreshing) setTraceRefreshing(false);
      }
    };

    if (activeTab !== "child" || !traceRootId) {
      abortAndRecover();
      return;
    }
    return () => {
      abortAndRecover();
    };
  }, [activeTab, traceRootId, hubUrl]);

  // Fetch full task trace when "child" tab is active + scoped throttled refresh on eventTick
  useEffect(() => {
    if (activeTab !== "child" || !traceRootId) return;

    const isInitialLoad = loadedTraceRootRef.current !== traceRootId;
    const isManualRefresh = traceRefreshNonce !== lastTraceRefreshNonceRef.current;

    if (isInitialLoad) {
      lastTraceRefreshNonceRef.current = traceRefreshNonce;
      fetchTraceNow(traceRootId, { initial: true });
      return;
    }

    if (isManualRefresh) {
      lastTraceRefreshNonceRef.current = traceRefreshNonce;
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      fetchTraceNow(traceRootId, { initial: false });
      return;
    }

    if (lastEventSessionId && !traceKnownSessionIds.has(lastEventSessionId)) {
      return;
    }

    const elapsed = Date.now() - lastTraceFetchAtRef.current;
    if (elapsed >= TRACE_REFRESH_THROTTLE_MS) {
      if (traceThrottleTimerRef.current !== null) {
        clearTimeout(traceThrottleTimerRef.current);
        traceThrottleTimerRef.current = null;
      }
      fetchTraceNow(traceRootId, { initial: false });
    } else if (traceThrottleTimerRef.current === null) {
      const targetRoot = traceRootId;
      traceThrottleTimerRef.current = setTimeout(() => {
        traceThrottleTimerRef.current = null;
        if (loadedTraceRootRef.current === targetRoot) {
          fetchTraceNow(targetRoot, { initial: false });
        }
      }, TRACE_REFRESH_THROTTLE_MS - elapsed);
    }
  }, [
    activeTab,
    traceRootId,
    eventTick,
    lastEventSessionId,
    traceKnownSessionIds,
    traceRefreshNonce,
    fetchTraceNow,
  ]);

  useEffect(() => {
    const cleanBotId = initialFocusBotId?.trim() ?? "";
    if (!cleanBotId) {
      lastConsumedFocusBotIdRef.current = null;
      return;
    }
    if (cleanBotId === lastConsumedFocusBotIdRef.current) return;
    lastConsumedFocusBotIdRef.current = cleanBotId;
    setSelectedTraceBotId(cleanBotId);
    if (activeChildSessionId) {
      pendingFocusChildIdRef.current = activeChildSessionId;
      setSelectedTraceSessionId(activeChildSessionId);
    }
    onClearInitialFocusBotId?.();
  }, [initialFocusBotId, activeChildSessionId, onClearInitialFocusBotId]);

  useEffect(() => {
    if (!activeChildSessionId) {
      prevActiveChildPropRef.current = null;
      return;
    }
    if (activeChildSessionId === prevActiveChildPropRef.current) return;
    prevActiveChildPropRef.current = activeChildSessionId;
    pendingFocusChildIdRef.current = activeChildSessionId;
    setSelectedTraceSessionId(activeChildSessionId);
  }, [activeChildSessionId]);

  useEffect(() => {
    const pendingId = pendingFocusChildIdRef.current;
    if (!pendingId || !liveTrace) return;
    const ownerBot = liveTrace.bots.find((b) =>
      b.sessions.some((s) => s.sessionId === pendingId),
    );
    if (ownerBot) {
      setSelectedTraceBotId(ownerBot.botId);
      setSelectedTraceSessionId(pendingId);
      pendingFocusChildIdRef.current = null;
    }
  }, [liveTrace, activeChildSessionId]);

  const selectedTraceBotIndex = useMemo(() => {
    if (!liveTrace || liveTrace.bots.length === 0) return -1;
    if (selectedTraceBotId) {
      const idx = liveTrace.bots.findIndex((b) => b.botId === selectedTraceBotId);
      if (idx >= 0) return idx;
    }
    if (activeChildSessionId) {
      const idx = liveTrace.bots.findIndex((b) =>
        b.sessions.some((s) => s.sessionId === activeChildSessionId),
      );
      if (idx >= 0) return idx;
    }
    if (session?.id) {
      const idx = liveTrace.bots.findIndex((b) =>
        b.sessions.some((s) => s.sessionId === session.id),
      );
      if (idx >= 0) return idx;
    }
    return 0;
  }, [liveTrace, selectedTraceBotId, activeChildSessionId, session?.id]);

  const selectedTraceBot =
    liveTrace && selectedTraceBotIndex >= 0 ? (liveTrace.bots[selectedTraceBotIndex] ?? null) : null;

  const selectedTraceSession = useMemo<TaskTraceSession | null>(() => {
    if (!selectedTraceBot || selectedTraceBot.sessions.length === 0) return null;
    if (selectedTraceSessionId) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === selectedTraceSessionId);
      if (matched) return matched;
    }
    if (activeChildSessionId) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === activeChildSessionId);
      if (matched) return matched;
    }
    if (session?.id) {
      const matched = selectedTraceBot.sessions.find((s) => s.sessionId === session.id);
      if (matched) return matched;
    }
    return selectedTraceBot.sessions[selectedTraceBot.sessions.length - 1] ?? null;
  }, [selectedTraceBot, selectedTraceSessionId, activeChildSessionId, session?.id]);

  const handleSelectTraceBot = useCallback(
    (botId: string) => {
      setSelectedTraceBotId(botId);
      const targetBot = liveTrace?.bots.find((b) => b.botId === botId);
      if (!targetBot || targetBot.sessions.length === 0) return;
      const alreadyOwned =
        selectedTraceSessionId &&
        targetBot.sessions.some((s) => s.sessionId === selectedTraceSessionId);
      if (alreadyOwned) return;
      const activeMatch = session?.id
        ? targetBot.sessions.find((s) => s.sessionId === session.id)
        : undefined;
      const picked = activeMatch ?? targetBot.sessions[targetBot.sessions.length - 1]!;
      setSelectedTraceSessionId(picked.sessionId);
      prevActiveChildPropRef.current = picked.sessionId;
      onSelectChildSession(picked.sessionId);
    },
    [liveTrace, selectedTraceSessionId, session?.id, onSelectChildSession],
  );

  const handleSelectTraceSession = useCallback(
    (sessionId: string) => {
      setSelectedTraceSessionId(sessionId);
      prevActiveChildPropRef.current = sessionId;
      onSelectChildSession(sessionId);
    },
    [onSelectChildSession],
  );

  const effectiveChildId = useMemo(() => {
    if (selectedTraceSession?.sessionId) {
      return selectedTraceSession.sessionId;
    }
    if (activeChildSessionId && aggregatedChildSessions.some((c) => c.id === activeChildSessionId)) {
      return activeChildSessionId;
    }
    if (activeChildSessionId && parentEventsLoading) {
      const fromAll = allSessions?.find((s) => s.id === activeChildSessionId);
      const belongsToOtherParent =
        Boolean(fromAll?.parentSessionId) && !chainIds.has(fromAll!.parentSessionId!);
      if (!belongsToOtherParent) {
        return activeChildSessionId;
      }
    }
    return aggregatedChildSessions[0]?.id ?? null;
  }, [
    selectedTraceSession?.sessionId,
    activeChildSessionId,
    aggregatedChildSessions,
    parentEventsLoading,
    allSessions,
    chainIds,
  ]);

  const activeChildStatus =
    selectedTraceSession?.status ??
    aggregatedChildSessions.find((c) => c.id === effectiveChildId)?.status ??
    (effectiveChildId ? allSessions?.find((s) => s.id === effectiveChildId)?.status : undefined);

  const fetchChildEventsNow = useCallback(
    (targetChildId: string, opts?: { initial?: boolean }) => {
      childAbortRef.current?.abort();
      if (failedChildLookupRef.current.has(targetChildId)) {
        loadedChildIdRef.current = targetChildId;
        setChildEvents([]);
        setChildLoading(false);
        return;
      }

      const ac = new AbortController();
      childAbortRef.current = ac;
      lastChildRefreshAtRef.current = Date.now();
      loadedChildIdRef.current = targetChildId;

      if (opts?.initial) {
        setChildLoading(true);
      }

      void fetchSessionEvents(hubUrl, targetChildId, { tail: 150, signal: ac.signal })
        .then((res) => {
          if (!ac.signal.aborted && loadedChildIdRef.current === targetChildId) {
            setChildEvents(res.events ?? []);
            setChildSubagentSummaries(Array.isArray(res.subagentSummaries) ? res.subagentSummaries : []);
          }
        })
        .catch((err) => {
          if (!isAbortError(err)) {
            const msg = err instanceof Error ? err.message : "";
            if (/\b404\b|not\s*found/i.test(msg)) {
              failedChildLookupRef.current.add(targetChildId);
            }
          }
        })
        .finally(() => {
          if (!ac.signal.aborted && loadedChildIdRef.current === targetChildId) {
            setChildLoading(false);
          }
        });
    },
    [hubUrl],
  );

  useEffect(() => {
    if (activeTab !== "child" || !effectiveChildId) {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      childAbortRef.current?.abort();
      childAbortRef.current = null;
      loadedChildIdRef.current = null;
      setChildEvents([]);
      setChildSubagentSummaries([]);
      setChildLoading(false);
      return;
    }

    return () => {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      childAbortRef.current?.abort();
      childAbortRef.current = null;
    };
  }, [activeTab, effectiveChildId, hubUrl]);

  useEffect(() => {
    if (activeTab !== "child" || !effectiveChildId) return;

    const isInitialOrSwitched = loadedChildIdRef.current !== effectiveChildId;
    const isManualRefresh = childRefreshNonce !== lastChildRefreshNonceRef.current;

    if (isInitialOrSwitched) {
      lastChildRefreshNonceRef.current = childRefreshNonce;
      setChildEvents([]);
      setChildSubagentSummaries([]);
      fetchChildEventsNow(effectiveChildId, { initial: true });
      return;
    }

    if (isManualRefresh) {
      lastChildRefreshNonceRef.current = childRefreshNonce;
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
      return;
    }

    if (lastEventSessionId !== undefined) {
      if (lastEventSessionId !== effectiveChildId) {
        return;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
      return;
    }

    if (activeChildStatus === "idle" || activeChildStatus === "closed") {
      return;
    }
    const elapsed = Date.now() - lastChildRefreshAtRef.current;
    if (elapsed >= CHILD_REFRESH_FALLBACK_COOLDOWN_MS) {
      if (childThrottleTimerRef.current !== null) {
        clearTimeout(childThrottleTimerRef.current);
        childThrottleTimerRef.current = null;
      }
      fetchChildEventsNow(effectiveChildId, { initial: false });
    } else if (childThrottleTimerRef.current === null) {
      const targetId = effectiveChildId;
      childThrottleTimerRef.current = setTimeout(() => {
        childThrottleTimerRef.current = null;
        if (loadedChildIdRef.current === targetId) {
          fetchChildEventsNow(targetId, { initial: false });
        }
      }, CHILD_REFRESH_FALLBACK_COOLDOWN_MS - elapsed);
    }
  }, [
    activeTab,
    effectiveChildId,
    hubUrl,
    eventTick,
    lastEventSessionId,
    activeChildStatus,
    childRefreshNonce,
    fetchChildEventsNow,
  ]);

  const childTurns = useMemo(
    () => buildConversationTimeline(childEvents, [], childSubagentSummaries),
    [childEvents, childSubagentSummaries],
  );

  const externalDelegations = useMemo(
    () => liveTrace?.externalDelegations ?? [],
    [liveTrace?.externalDelegations],
  );

  const childTabBadge: string | number | undefined =
    liveTrace && (liveTrace.summary.sessionCount > 0 || externalDelegations.length > 0)
      ? externalDelegations.length > 0
        ? `${liveTrace.summary.botCount}·${liveTrace.summary.sessionCount}+${externalDelegations.length}`
        : `${liveTrace.summary.botCount}·${liveTrace.summary.sessionCount}`
      : aggregatedChildSessions.length > 0
        ? aggregatedChildSessions.length
        : undefined;

  useEffect(() => {
    if (activeTab !== "child" || !session) {
      return;
    }
    const ac = new AbortController();
    void fetchSessionDelegationBatches(hubUrl, session.id, {
      includeTree: true,
      signal: ac.signal,
    })
      .then((res) => {
        if (!ac.signal.aborted) {
          setDelegationBatches(res.batches ?? []);
        }
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, [activeTab, hubUrl, session?.id, eventTick, batchRefreshNonce]);

  const handleFlushDelegationBatch = useCallback(
    async (batchId: string) => {
      setBusyBatchId(batchId);
      try {
        await flushDelegationBatch(hubUrl, batchId);
        setBatchRefreshNonce((n) => n + 1);
        setTraceRefreshNonce((n) => n + 1);
      } finally {
        setBusyBatchId(null);
      }
    },
    [hubUrl],
  );

  const handleCancelDelegationBatch = useCallback(
    async (batchId: string) => {
      setBusyBatchId(batchId);
      try {
        await cancelDelegationBatch(hubUrl, batchId);
        setBatchRefreshNonce((n) => n + 1);
        setTraceRefreshNonce((n) => n + 1);
      } finally {
        setBusyBatchId(null);
      }
    },
    [hubUrl],
  );

  const refreshTrace = useCallback(() => {
    setTraceRefreshNonce((n) => n + 1);
    setBatchRefreshNonce((n) => n + 1);
  }, []);

  const refreshChildEvents = useCallback(() => {
    setChildRefreshNonce((n) => n + 1);
  }, []);

  return {
    liveTrace,
    traceLoading,
    traceRefreshing,
    traceError,
    traceMetric,
    setTraceMetric,
    selectedTraceBot,
    selectedTraceBotIndex,
    selectedTraceSession,
    handleSelectTraceBot,
    handleSelectTraceSession,
    refreshTrace,
    externalDelegations,
    delegationBatches,
    busyBatchId,
    handleFlushDelegationBatch,
    handleCancelDelegationBatch,
    childTurns,
    childLoading,
    refreshChildEvents,
    childTabBadge,
  };
}
