import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  createDebouncedScheduler,
  getHubApiToken,
  getSessionDisplayTitle,
  isCrossOriginHub,
  toWsUrl,
  type DurableEventRecord,
  type ExternalDelegationRecord,
  type LiveStepUsage,
  type NodeSummary,
  type SessionDerivedState,
  type SessionPlanSnapshot,
  type SessionSummary,
  type UiWsEphemeralMode,
  type UiWsSubscribeMessage,
} from "../lib/api.js";
import {
  classifyDurableWsEvent,
  nextWsReconnectDelayMs,
  routeToHash,
  type ConnectionState,
  type LiveRolloverEvent,
  type MainRoute,
  type SidebarSection,
  type UiWsRefreshScope,
} from "../lib/app-routing.js";
import { createRafDeltaBatcher } from "../lib/raf-delta-batcher.js";
import { isSessionTurnActive } from "../lib/rollback-ux.js";
import {
  clearSessionLaneUnseen,
  evaluateBackgroundTurnNotification,
  markSessionLaneUnseen,
} from "../lib/session-read-state.js";
import {
  STREAM_RATE_REFRESH_MS,
  StreamRateTracker,
} from "../lib/stream-rate.js";
import { liveStreamStore } from "../lib/live-stream-store.js";
import { dispatchSidechatWsEvent } from "../components/inspector/sidechat-helpers.js";
import {
  dispatchRaceUpdatedEvent,
  type RaceUpdatedEventDetail,
} from "../components/race/race-events.js";
import { dispatchCollabRoomWsEvent } from "../lib/collab-room-store.js";
import type { CollabRoomEvent } from "../lib/collab-room-api.js";
import {
  dispatchCompactionUpdateEvent,
  dispatchSessionNativeMetaEvent,
} from "../components/conversation/useSessionNativeCapabilities.js";
import { dispatchExternalDelegationUpdatedEvent } from "../components/conversation/federation-events.js";
import { dispatchSessionQueueUpdatedEvent } from "../components/conversation/useSessionQueue.js";
import {
  dispatchPluginApprovalResolvedWsEvent,
  dispatchPluginSnapshotUpdatedWsEvent,
  dispatchPluginsUpdatedWsEvent,
  refreshHubPlugins,
} from "../lib/plugin-store.js";
import type { ProviderNativeCapabilitiesSnapshot, SessionQueueState } from "../lib/api.js";
import { isTauriDesktop, sendNativeNotification } from "../lib/tauri-bridge.js";
import {
  createWsHeartbeatWatchdog,
  evaluateForegroundCatchUp,
  RUNNING_SESSION_RECONCILE_INTERVAL_MS,
  shouldReconcileStaleRunningSessions,
  type WsHeartbeatWatchdog,
} from "../lib/ws-self-heal.js";
import type { HubStateSnapshot } from "./useHubConnection.js";
import type { WebBundleCheckTrigger } from "../lib/web-bundle-sync.js";

export interface UseHubWebSocketParams {
  hubUrl: string;
  connState: ConnectionState;
  authEpoch: number;
  activeProfile: string;
  isSecondaryWindow?: boolean;
  nodes: NodeSummary[];
  sessions: SessionSummary[];
  setSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  stateSnapshotRef: MutableRefObject<HubStateSnapshot>;
  routeRef: MutableRefObject<MainRoute>;
  inspectorOpenRef: MutableRefObject<boolean>;
  inspectorChildSessionIdRef: MutableRefObject<string | null>;
  navigateGuardedRef: MutableRefObject<
    (
      next: MainRoute,
      opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
    ) => Promise<boolean>
  >;
  refreshAll: (
    targetUrl?: string,
    opts?: {
      checkWebBundleOnLegacyHub?: boolean;
      webBundleTrigger?: WebBundleCheckTrigger;
    },
  ) => Promise<unknown>;
  refreshSessions: (
    targetUrl?: string,
    opts?: { reloadOnAnyActiveSessionChange?: boolean },
  ) => Promise<void>;
  refreshWorkstreams: () => Promise<void>;
  refreshInbox: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshObservatory: () => Promise<void>;
  checkHubWebBundleUpdate?: (
    targetHubUrl: string,
    opts?: {
      trigger?: WebBundleCheckTrigger;
      remoteBundleId?: string | null;
      token?: string | null;
      ignoreDirtyDrafts?: boolean;
    },
  ) => Promise<unknown>;
  /** Active session ID subscribed for `active_only` ephemeral streaming. */
  activeSessionId?: string | null;
  /** Ephemeral delta delivery mode (defaults to `"all"` when omitted for backward compat). */
  ephemeralMode?: UiWsEphemeralMode;
  /** Records monotonic remote high-water `syncSeq` from `/ws/ui` `hello` & durable envelopes (never advances applied delta cursor). */
  noteSyncSeq?: (syncSeq: number) => void;
  /** Applies incremental `/api/v1/sync/delta` catch-up; returns `"fallback"` on gap/reset/older Hub. */
  applySyncDelta?: (
    targetUrl?: string,
    opts?: {
      maxPages?: number;
      onAppliedSummary?: (summary: {
        sessionUpsertCount: number;
        sessionDeleteCount: number;
      }) => void;
    },
  ) => Promise<"applied" | "fallback">;
}

export const HYDRATABLE_TERMINAL_DURABLE_KINDS = new Set([
  "assistant_final",
  "usage",
  "error",
  "cancelled",
]);

const MAX_HYDRATED_DURABLE_EVENTS_PER_SESSION = 24;

/**
 * Extracts a validated `DurableEventRecord` from an incoming `/ws/ui` durable frame
 * for immediate in-place hydration of terminal turn events (`assistant_final`, `usage`,
 * `error`, `cancelled`) without waiting for the 250ms debounced HTTP `fetchSessionEvents`.
 */
export function extractHydratableDurableEvent(raw: unknown): DurableEventRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const kind = typeof e.kind === "string" ? e.kind : "";
  const payload =
    e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
      ? (e.payload as Record<string, unknown>)
      : {};
  const isHydratableJobState =
    kind === "job_state" &&
    (payload.state === "interrupted_unknown" ||
      payload.state === "failed" ||
      payload.state === "cancelled");
  if (!HYDRATABLE_TERMINAL_DURABLE_KINDS.has(kind) && !isHydratableJobState) return null;
  const seq = e.seq;
  const eventId = e.eventId;
  const sessionId = e.sessionId;
  const turnIndex = e.turnIndex;
  if (
    typeof seq !== "number" ||
    !Number.isFinite(seq) ||
    seq < 0 ||
    typeof eventId !== "string" ||
    eventId.length === 0 ||
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof turnIndex !== "number" ||
    !Number.isFinite(turnIndex) ||
    turnIndex < 0
  ) {
    return null;
  }
  const generation =
    typeof e.generation === "number" && Number.isFinite(e.generation) && e.generation > 0
      ? e.generation
      : 1;
  const createdAt =
    typeof e.createdAt === "number" && Number.isFinite(e.createdAt) && e.createdAt > 0
      ? e.createdAt
      : Date.now();
  return {
    seq,
    eventId,
    sessionId,
    turnIndex,
    generation,
    kind,
    payload,
    createdAt,
  };
}

/**
 * Appends a hydrated terminal `DurableEventRecord` to the per-session map, deduplicated by
 * `seq` / `eventId` and kept in ascending `seq` order. Leaves all other session keys untouched
 * so idle `ConversationStage` instances receive identical prop references and never re-render.
 */
export function appendHydratedDurableEvent(
  prev: Record<string, DurableEventRecord[]>,
  record: DurableEventRecord,
  maxPerSession: number = MAX_HYDRATED_DURABLE_EVENTS_PER_SESSION,
): Record<string, DurableEventRecord[]> {
  const existing = prev[record.sessionId];
  if (existing && existing.some((item) => item.seq === record.seq && item.eventId === record.eventId)) {
    return prev;
  }
  const deduped = (existing ?? []).filter(
    (item) => item.seq !== record.seq && item.eventId !== record.eventId,
  );
  deduped.push(record);
  deduped.sort((a, b) => a.seq - b.seq);
  const bounded = deduped.length > maxPerSession ? deduped.slice(-maxPerSession) : deduped;
  return {
    ...prev,
    [record.sessionId]: bounded,
  };
}

/**
 * Dispatches an OS native notification only from the primary desktop window (`"main"`),
 * suppressing duplicates when secondary pop-out or Spotlight windows (`isSecondaryWindow === true`)
 * are open. When `hashRoute` is provided and valid, wires click-to-jump navigation through Tauri
 * (`send_native_notification`) or Browser `Notification.onclick`.
 */
export function dispatchPrimaryNativeNotification(
  isSecondaryWindow: boolean | undefined,
  title: string,
  body: string,
  hashRoute?: string,
): boolean {
  if (isSecondaryWindow) return false;
  void sendNativeNotification(title, body, hashRoute);
  return true;
}

/**
 * Immediately reconciles a parent session's live `activeSidechatsCount` from a sidechat
 * durable WS payload, returning the original array reference when unchanged.
 */
export function applyParentActiveSidechatsCountUpdate(
  prev: readonly SessionSummary[],
  payloadObj: Record<string, unknown> | null | undefined,
): SessionSummary[] {
  if (
    typeof payloadObj?.parentSessionId !== "string" ||
    payloadObj.parentSessionId.length === 0 ||
    typeof payloadObj?.parentActiveSidechatsCount !== "number" ||
    !Number.isFinite(payloadObj.parentActiveSidechatsCount)
  ) {
    return prev as SessionSummary[];
  }
  const parentId = payloadObj.parentSessionId;
  const nextCount = Math.max(0, Math.trunc(payloadObj.parentActiveSidechatsCount));
  let changed = false;
  const next = prev.map((s) => {
    if (s.id !== parentId) return s;
    if ((s.activeSidechatsCount ?? 0) === nextCount) return s;
    changed = true;
    return { ...s, activeSidechatsCount: nextCount };
  });
  return changed ? next : (prev as SessionSummary[]);
}

export interface UiWsSubscriptionTarget {
  activeSessionId: string | null;
  ephemeralMode: UiWsEphemeralMode;
}

/**
 * Computes `/ws/ui` ephemeral subscription scope:
 * - `"active_only"` during single-session viewing (drops background streaming traffic).
 * - `"all"` strictly while split-view, Sidechat inspector, or a multi-lane race needs multiple live streams.
 */
export function resolveUiWsSubscription(params: {
  route: MainRoute;
  splitSessionId?: string | null;
  inspectorOpen?: boolean;
  inspectorTab?: string;
  sessions: readonly SessionSummary[];
}): UiWsSubscriptionTarget {
  const activeSessionId = params.route.kind === "session" ? params.route.sessionId : null;
  const activeSession = activeSessionId
    ? (params.sessions.find((s) => s.id === activeSessionId) ?? null)
    : null;
  const hasSidechatOpen = Boolean(params.inspectorOpen && params.inspectorTab === "sidechat");
  const ephemeralMode: UiWsEphemeralMode =
    params.splitSessionId || hasSidechatOpen || activeSession?.raceId ? "all" : "active_only";
  return { activeSessionId, ephemeralMode };
}

export function useHubWebSocket({
  hubUrl,
  connState,
  authEpoch,
  activeProfile: _activeProfile,
  isSecondaryWindow = false,
  nodes,
  sessions,
  setSessions,
  stateSnapshotRef,
  routeRef,
  inspectorOpenRef,
  inspectorChildSessionIdRef,
  navigateGuardedRef,
  refreshAll,
  refreshSessions,
  refreshWorkstreams,
  refreshInbox,
  refreshNodes,
  refreshProjects,
  refreshObservatory,
  checkHubWebBundleUpdate,
  activeSessionId = null,
  ephemeralMode = "all",
  noteSyncSeq,
  applySyncDelta,
}: UseHubWebSocketParams) {
  const [wsConnected, setWsConnected] = useState(false);
  const [wsDisconnectedSince, setWsDisconnectedSince] = useState<number | null>(null);
  const [showWsReconnectBanner, setShowWsReconnectBanner] = useState(false);

  const [liveRolloverEvent, setLiveRolloverEvent] = useState<LiveRolloverEvent | null>(null);
  const [eventTick, setEventTick] = useState(0);
  const [cronEventTick, setCronEventTick] = useState(0);
  const [takeoverEventTick, setTakeoverEventTick] = useState(0);
  const [lastEventSessionId, setLastEventSessionId] = useState<string | null>(null);
  const [workstreamEventTick, setWorkstreamEventTick] = useState(0);
  const [lastEventWorkstreamId, setLastEventWorkstreamId] = useState<string | null>(null);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [sessionCheckpointTickBySession, setSessionCheckpointTickBySession] = useState<
    Record<string, number>
  >({});

  const manualWsReconnectRef = useRef<(() => void) | null>(null);
  const wsHealthActionRef = useRef<{ pingOrReconnect: () => void } | null>(null);
  const activeWsRef = useRef<WebSocket | null>(null);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const ephemeralModeRef = useRef<UiWsEphemeralMode>(ephemeralMode);
  ephemeralModeRef.current = ephemeralMode;
  const noteSyncSeqRef = useRef(noteSyncSeq);
  noteSyncSeqRef.current = noteSyncSeq;
  const applySyncDeltaRef = useRef(applySyncDelta);
  applySyncDeltaRef.current = applySyncDelta;
  const wsConnectedRef = useRef(wsConnected);
  wsConnectedRef.current = wsConnected;
  const isSecondaryWindowRef = useRef(isSecondaryWindow);
  isSecondaryWindowRef.current = isSecondaryWindow;
  const checkHubWebBundleUpdateRef = useRef(checkHubWebBundleUpdate);
  checkHubWebBundleUpdateRef.current = checkHubWebBundleUpdate;
  const lastSessionWsFrameAtRef = useRef<Map<string, number>>(new Map());
  const hiddenSinceRef = useRef<number | null>(null);
  const lastFocusCatchUpAtRef = useRef<number | null>(null);
  const turnStartedAtBySessionRef = useRef<Map<string, number>>(new Map());
  const streamRateTrackerRef = useRef<StreamRateTracker>(new StreamRateTracker());
  const streamRateTimerRef = useRef<number | null>(null);
  const resumedFromAsyncBySessionRef = useRef<Set<string>>(new Set());
  const lastNotifiedTurnKeyBySessionRef = useRef<Map<string, string>>(new Map());
  const prevSessionLifecycleRef = useRef<
    Map<string, { status: string; derivedState?: SessionDerivedState }>
  >(new Map());

  const stopStreamRateTicker = useCallback(() => {
    if (streamRateTimerRef.current !== null) {
      window.clearInterval(streamRateTimerRef.current);
      streamRateTimerRef.current = null;
    }
  }, []);

  const syncStreamRateSnapshotNow = useCallback(() => {
    if (streamRateTrackerRef.current.size === 0) {
      liveStreamStore.setStreamRates({});
      return;
    }
    liveStreamStore.setStreamRates(streamRateTrackerRef.current.snapshotAll(Date.now()));
  }, []);

  const ensureStreamRateTicker = useCallback(() => {
    if (typeof window === "undefined") return;
    if (streamRateTimerRef.current !== null) return;
    syncStreamRateSnapshotNow();
    streamRateTimerRef.current = window.setInterval(() => {
      if (
        streamRateTrackerRef.current.size === 0 &&
        !liveStreamStore.hasAnyLiveTextOrThinking()
      ) {
        liveStreamStore.setStreamRates({});
        stopStreamRateTicker();
        return;
      }
      syncStreamRateSnapshotNow();
    }, STREAM_RATE_REFRESH_MS);
  }, [syncStreamRateSnapshotNow, stopStreamRateTicker]);

  useEffect(() => stopStreamRateTicker, [stopStreamRateTicker]);

  const clearLiveStepUsage = useCallback((sessionId: string) => {
    liveStreamStore.clearStepUsage(sessionId);
  }, []);

  const pruneLiveStateForSessions = useCallback(
    (nextSessions: SessionSummary[]) => {
      const activeIds = new Set(
        nextSessions.filter((s) => isSessionTurnActive(s.status)).map((s) => s.id),
      );
      streamRateTrackerRef.current.pruneSessions(activeIds);
      liveStreamStore.pruneForSessions(nextSessions);
      if (streamRateTrackerRef.current.size === 0 && !liveStreamStore.hasAnyLiveTextOrThinking()) {
        stopStreamRateTicker();
      }
    },
    [stopStreamRateTicker],
  );

  const triggerSessionReload = useCallback((sessionId: string) => {
    liveStreamStore.bumpDurableEventTick(sessionId);
    setLastEventSessionId(sessionId);
    setEventTick((t) => t + 1);
  }, []);

  const clearLiveStateForHubSwitch = useCallback(() => {
    stopStreamRateTicker();
    streamRateTrackerRef.current.clearAll();
    liveStreamStore.clearAll();
    lastSessionWsFrameAtRef.current.clear();
    turnStartedAtBySessionRef.current.clear();
    resumedFromAsyncBySessionRef.current.clear();
    lastNotifiedTurnKeyBySessionRef.current.clear();
    prevSessionLifecycleRef.current.clear();
  }, [stopStreamRateTicker]);

  // Track session lifecycle transitions for accurate turn durations & async-callback resumption
  useEffect(() => {
    const nextMap = new Map<string, { status: string; derivedState?: SessionDerivedState }>();
    const now = Date.now();
    for (const s of sessions) {
      const prev = prevSessionLifecycleRef.current.get(s.id);
      if (isSessionTurnActive(s.status)) {
        if (!turnStartedAtBySessionRef.current.has(s.id)) {
          turnStartedAtBySessionRef.current.set(
            s.id,
            typeof s.activeTurnStartedAt === "number" && s.activeTurnStartedAt > 0
              ? s.activeTurnStartedAt
              : now,
          );
        }
        if (
          prev &&
          (prev.derivedState === "waiting_delegation" || prev.derivedState === "waiting_wakeup")
        ) {
          resumedFromAsyncBySessionRef.current.add(s.id);
        }
        if (!prev || !isSessionTurnActive(prev.status)) {
          lastNotifiedTurnKeyBySessionRef.current.delete(s.id);
        }
        clearSessionLaneUnseen([s.id, s.logicalLaneId]);
      } else if (
        s.derivedState === "waiting_delegation" ||
        s.derivedState === "waiting_wakeup" ||
        s.derivedState === "needs_you"
      ) {
        clearSessionLaneUnseen([s.id, s.logicalLaneId], { onlyStatus: "completed" });
      }
      nextMap.set(s.id, { status: s.status, derivedState: s.derivedState });
    }
    prevSessionLifecycleRef.current = nextMap;
  }, [sessions]);

  // Show gentle reconnect banner only when WS remains disconnected > 3000ms (PR-A-P0-8)
  useEffect(() => {
    if (connState !== "connected" || wsConnected || wsDisconnectedSince === null) {
      setShowWsReconnectBanner(false);
      return;
    }
    const elapsed = Date.now() - wsDisconnectedSince;
    if (elapsed >= 3000) {
      setShowWsReconnectBanner(true);
      return;
    }
    const timer = window.setTimeout(() => setShowWsReconnectBanner(true), 3000 - elapsed);
    return () => window.clearTimeout(timer);
  }, [connState, wsConnected, wsDisconnectedSince]);

  // Live Hub /ws/ui subscription with 60fps rAF delta coalescing, immediate plan_update in-place sync,
  // scoped durable refreshes, exponential backoff & reconnect catch-up (P2-5, PR-A-P0-8, PR-B-1)
  useEffect(() => {
    if (connState !== "connected") return;
    let closed = false;
    let ws: WebSocket | null = null;
    let activeWatchdog: WsHeartbeatWatchdog | null = null;
    let reconnectTimer: number | null = null;
    let hasOpenedOnce = false;
    let reconnectAttempt = 0;

    const pendingScopes = new Set<UiWsRefreshScope>();
    const pendingEventSessionIds = new Set<string>();
    let latestEventSessionIdInBatch: string | null = null;
    let hasSessionEventTickInBatch = false;

    const pendingEventWorkstreamIds = new Set<string>();
    let latestEventWorkstreamIdInBatch: string | null = null;
    let hasWorkstreamEventTickInBatch = false;
    let hasWildcardWorkstreamInBatch = false;
    let hasCronEventTickInBatch = false;
    let hasSessionDerivedTriggerInBatch = false;

    const durableRefresh = createDebouncedScheduler(() => {
      if (closed) return;

      if (hasSessionEventTickInBatch) {
        const activeInspectedChildId = inspectorOpenRef.current
          ? inspectorChildSessionIdRef.current
          : null;
        const currentRouteSessionId =
          routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
        const routeHit = Boolean(
          currentRouteSessionId && pendingEventSessionIds.has(currentRouteSessionId),
        );
        const childHit = Boolean(
          activeInspectedChildId &&
            activeInspectedChildId !== currentRouteSessionId &&
            pendingEventSessionIds.has(activeInspectedChildId),
        );
        const resolvedEventSid = routeHit
          ? currentRouteSessionId
          : childHit
            ? activeInspectedChildId
            : latestEventSessionIdInBatch;
        // Notify every session that received durable events in this batch independently
        // so Split View & Race Arena panes never starve each other during concurrent activity.
        if (pendingEventSessionIds.size > 0) {
          liveStreamStore.bumpDurableEventTicks(pendingEventSessionIds);
        }
        pendingEventSessionIds.clear();
        latestEventSessionIdInBatch = null;
        hasSessionEventTickInBatch = false;

        if (routeHit && childHit && activeInspectedChildId) {
          pendingEventSessionIds.add(activeInspectedChildId);
          latestEventSessionIdInBatch = activeInspectedChildId;
          hasSessionEventTickInBatch = true;
          durableRefresh.schedule();
        }

        setLastEventSessionId(resolvedEventSid);
        setEventTick((t) => t + 1);
      } else {
        pendingEventSessionIds.clear();
        latestEventSessionIdInBatch = null;
      }

      if (hasWorkstreamEventTickInBatch) {
        const currentRouteWorkstreamId =
          routeRef.current.kind === "workstream" ? routeRef.current.workstreamId : null;
        const resolvedWsId = hasWildcardWorkstreamInBatch
          ? null
          : currentRouteWorkstreamId && pendingEventWorkstreamIds.has(currentRouteWorkstreamId)
            ? currentRouteWorkstreamId
            : latestEventWorkstreamIdInBatch;
        pendingEventWorkstreamIds.clear();
        latestEventWorkstreamIdInBatch = null;
        hasWorkstreamEventTickInBatch = false;
        hasWildcardWorkstreamInBatch = false;

        setLastEventWorkstreamId(resolvedWsId);
        setWorkstreamEventTick((t) => t + 1);
      } else {
        pendingEventWorkstreamIds.clear();
        latestEventWorkstreamIdInBatch = null;
        hasWildcardWorkstreamInBatch = false;
      }

      if (hasCronEventTickInBatch) {
        hasCronEventTickInBatch = false;
        setCronEventTick((t) => t + 1);
      }

      const requireSessionDelta = hasSessionDerivedTriggerInBatch;
      hasSessionDerivedTriggerInBatch = false;

      const scopes = new Set(pendingScopes);
      pendingScopes.clear();

      if (scopes.has("all")) {
        void refreshAll();
        return;
      }
      const hasDeltaEligibleScope =
        scopes.has("sessions") ||
        scopes.has("workstreams") ||
        scopes.has("inbox") ||
        scopes.has("nodes");
      const fallbackScopedRefresh = () => {
        if (closed) return;
        if (scopes.has("sessions")) void refreshSessions();
        if (scopes.has("workstreams")) void refreshWorkstreams();
        if (scopes.has("inbox")) void refreshInbox();
        if (scopes.has("nodes")) void refreshNodes();
      };
      if (hasDeltaEligibleScope && applySyncDeltaRef.current) {
        let appliedSessionUpserts = 0;
        let appliedSessionDeletes = 0;
        void applySyncDeltaRef.current(undefined, {
          onAppliedSummary: (summary) => {
            appliedSessionUpserts = summary.sessionUpsertCount;
            appliedSessionDeletes = summary.sessionDeleteCount;
          },
        }).then((status) => {
          if (status === "fallback") {
            fallbackScopedRefresh();
          } else if (
            requireSessionDelta &&
            scopes.has("sessions") &&
            appliedSessionUpserts === 0 &&
            appliedSessionDeletes === 0 &&
            !closed
          ) {
            // Backward compatibility: older Hubs without v45 cron/delegation sync_changelog triggers
            // return empty session upserts on delta sync; fall back to refreshSessions() cleanly.
            void refreshSessions();
          }
        });
      } else {
        fallbackScopedRefresh();
      }
      if (scopes.has("projects")) void refreshProjects();
      if (scopes.has("observatory")) void refreshObservatory();
    }, 250);

    const deltaBatcher = createRafDeltaBatcher<{ sessionId: string; kind: "text" | "thinking"; text: string }>(
      (batch) => {
        if (closed) return;
        const textAgg: Record<string, string> = {};
        const thinkAgg: Record<string, string> = {};
        for (const item of batch) {
          if (item.kind === "text") {
            textAgg[item.sessionId] = (textAgg[item.sessionId] ?? "") + item.text;
          } else {
            thinkAgg[item.sessionId] = (thinkAgg[item.sessionId] ?? "") + item.text;
          }
        }
        if (Object.keys(textAgg).length > 0) {
          liveStreamStore.appendTextBatch(textAgg);
        }
        if (Object.keys(thinkAgg).length > 0) {
          liveStreamStore.appendThinkingBatch(thinkAgg);
        }
      },
    );

    const stepUsageBatcher = createRafDeltaBatcher<LiveStepUsage>((batch) => {
      if (closed || batch.length === 0) return;
      const latestBySession: Record<string, LiveStepUsage> = {};
      for (const item of batch) {
        latestBySession[item.sessionId] = item;
      }
      liveStreamStore.setStepUsageBatch(latestBySession);
    });

    const clearSessionLiveStepUsage = (sid: string) => {
      stepUsageBatcher.flushNow();
      liveStreamStore.clearStepUsage(sid);
    };

    const sendSubscribeFrame = (socket: WebSocket | null) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      const frame: UiWsSubscribeMessage = {
        type: "subscribe",
        activeSessionId: activeSessionIdRef.current ?? null,
        ephemeralMode: ephemeralModeRef.current,
      };
      try {
        socket.send(JSON.stringify(frame));
      } catch {
        // Ignore transient send failure while socket is closing
      }
    };

    const handleDisconnect = (disconnectedSocket: WebSocket) => {
      if (ws !== disconnectedSocket) return;
      ws = null;
      if (activeWsRef.current === disconnectedSocket) {
        activeWsRef.current = null;
      }
      activeWatchdog?.stop();
      activeWatchdog = null;
      setWsConnected(false);
      if (!closed) {
        setWsDisconnectedSince((prev) => prev ?? Date.now());
        const delay = nextWsReconnectDelayMs(reconnectAttempt);
        reconnectAttempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      }
    };

    const connect = () => {
      if (closed) return;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeWatchdog?.stop();
      activeWatchdog = null;
      const wsToken = isCrossOriginHub(hubUrl) ? getHubApiToken() : null;
      const socket = new WebSocket(toWsUrl(hubUrl, "/ws/ui", wsToken));
      ws = socket;
      activeWsRef.current = socket;
      const watchdog = createWsHeartbeatWatchdog({
        ws: socket,
        onTimeoutClose: () => {
          handleDisconnect(socket);
        },
      });
      activeWatchdog = watchdog;
      socket.onopen = () => {
        if (closed || ws !== socket) return;
        const wasReconnect = hasOpenedOnce;
        hasOpenedOnce = true;
        reconnectAttempt = 0;
        setWsConnected(true);
        setWsDisconnectedSince(null);
        setShowWsReconnectBanner(false);
        watchdog.start();
        sendSubscribeFrame(socket);
        if (wasReconnect) {
          deltaBatcher.cancel();
          stepUsageBatcher.cancel();
          stopStreamRateTicker();
          streamRateTrackerRef.current.clearAll();
          liveStreamStore.clearAll();
          setReconnectTick((t) => t + 1);
          setCronEventTick((t) => t + 1);
          void refreshHubPlugins(hubUrl, { force: true });
          const triggerReconnectFullRefresh = () =>
            void refreshAll(undefined, {
              checkWebBundleOnLegacyHub: true,
              webBundleTrigger: "reconnect",
            });
          if (applySyncDeltaRef.current) {
            void applySyncDeltaRef.current().then((status) => {
              if (status === "fallback") {
                triggerReconnectFullRefresh();
              }
            });
          } else {
            triggerReconnectFullRefresh();
          }
        }
      };
      socket.onclose = () => {
        handleDisconnect(socket);
      };
      socket.onmessage = (msg) => {
        if (closed || ws !== socket) return;
        try {
          type EphemeralInner = {
            type?: string;
            text?: string;
            inputTokens?: number;
            cachedTokens?: number;
            uncachedInputTokens?: number;
            outputTokens?: number;
            currentContextTokens?: number;
            turnIndex?: number;
            stepIndex?: number;
          };
          const parsed = JSON.parse(String(msg.data)) as {
            type?: string;
            scope?: string;
            syncSeq?: number;
            event?: {
              type?: string;
              supportsPing?: boolean;
              seq?: number;
              eventId?: string;
              generation?: number;
              sessionId?: string;
              workstreamId?: string | null;
              rootSessionId?: string;
              turnIndex?: number;
              createdAt?: number;
              timestamp?: number;
              kind?: string;
              payload?: {
                state?: string;
                workstreamId?: string | null;
                toolName?: string;
                summary?: string;
                removed?: boolean;
                snapshot?: SessionPlanSnapshot | null;
                entries?: SessionPlanSnapshot["entries"];
                planId?: string;
                markdown?: string;
                source?: SessionPlanSnapshot["source"];
                fromSessionId?: string;
                toSessionId?: string;
                successorSessionId?: string;
                logicalLaneId?: string;
                generationIndex?: number;
                rolloverReason?: string | null;
                reason?: string | null;
                continuityBrief?: string | null;
                rolloverCount?: number;
                rootSessionId?: string;
                takeoverId?: string;
                decisionId?: string;
                title?: string;
                question?: string;
                id?: string;
                nodeId?: string;
                profileId?: string;
                leaseId?: string;
                origin?: string;
                status?: string;
                hintUrl?: string;
                botName?: string;
                totalInputTokens?: number;
                totalCachedTokens?: number;
                totalOutputTokens?: number;
                lastTurnInputTokens?: number;
                lastTurnContextTokens?: number | null;
                peakContextTokens?: number;
                stepCount?: number;
                text?: string;
                action?: string;
                delegation?: ExternalDelegationRecord;
                externalDelegationId?: string;
                parentSessionId?: string;
                parentActiveSidechatsCount?: number;
                edgeKind?: string;
                activeParentSessionId?: string;
                delegationAncestorSessionIds?: string[];
                parentDerivedState?: SessionDerivedState;
                parentActiveDelegationsCount?: number;
                parentActiveDelegationTargets?: string[];
                provider?: string;
                kind?: string;
                tokensBefore?: number;
                tokensAfter?: number;
                sessionId?: string;
              };
              delta?: EphemeralInner;
              event?: EphemeralInner;
            };
          };
          if (watchdog.noteFrame(parsed)) {
            return;
          }
          if (parsed.scope === "system") {
            const sysEvent = parsed.event as
              | { type?: unknown; latestSyncSeq?: unknown }
              | undefined;
            const sysType = sysEvent?.type;
            if (
              sysType === "hello" &&
              typeof sysEvent?.latestSyncSeq === "number" &&
              Number.isSafeInteger(sysEvent.latestSyncSeq) &&
              sysEvent.latestSyncSeq > 0
            ) {
              noteSyncSeqRef.current?.(sysEvent.latestSyncSeq);
            }
            if (sysType === "provider_quota_updated" && typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent("nous:provider-quota-updated", { detail: parsed.event }),
              );
            }
            return;
          }
          if (
            parsed.scope === "durable" &&
            typeof parsed.syncSeq === "number" &&
            Number.isSafeInteger(parsed.syncSeq) &&
            parsed.syncSeq > 0
          ) {
            noteSyncSeqRef.current?.(parsed.syncSeq);
          }
          if (parsed.event?.sessionId) {
            lastSessionWsFrameAtRef.current.set(parsed.event.sessionId, Date.now());
          }
          if (parsed.scope === "ephemeral" && parsed.event?.sessionId) {
            const sid = parsed.event.sessionId;
            const inner = parsed.event.delta ?? parsed.event.event;
            if (inner?.type === "text_delta" && inner.text) {
              const nowTs = Date.now();
              if (!turnStartedAtBySessionRef.current.has(sid)) {
                turnStartedAtBySessionRef.current.set(sid, nowTs);
                streamRateTrackerRef.current.recordTurnStart(sid, nowTs);
              }
              streamRateTrackerRef.current.recordDelta(sid, inner.text, nowTs);
              ensureStreamRateTicker();
              deltaBatcher.push({ sessionId: sid, kind: "text", text: inner.text });
            } else if (inner?.type === "thinking_delta" && inner.text) {
              const nowTs = Date.now();
              if (!turnStartedAtBySessionRef.current.has(sid)) {
                turnStartedAtBySessionRef.current.set(sid, nowTs);
                streamRateTrackerRef.current.recordTurnStart(sid, nowTs);
              }
              streamRateTrackerRef.current.recordDelta(sid, inner.text, nowTs);
              ensureStreamRateTicker();
              deltaBatcher.push({ sessionId: sid, kind: "thinking", text: inner.text });
            } else if (inner?.type === "step_usage") {
              const inputTokens = Number.isFinite(inner.inputTokens) ? Number(inner.inputTokens) : 0;
              const cachedTokens = Number.isFinite(inner.cachedTokens) ? Number(inner.cachedTokens) : 0;
              const uncachedInputTokens = Number.isFinite(inner.uncachedInputTokens)
                ? Number(inner.uncachedInputTokens)
                : Math.max(0, inputTokens - cachedTokens);
              const outputTokens = Number.isFinite(inner.outputTokens) ? Number(inner.outputTokens) : 0;
              const currentContextTokens = Number.isFinite(inner.currentContextTokens)
                ? Number(inner.currentContextTokens)
                : 0;
              stepUsageBatcher.push({
                sessionId: sid,
                ...(parsed.event.rootSessionId ? { rootSessionId: parsed.event.rootSessionId } : {}),
                inputTokens,
                cachedTokens,
                uncachedInputTokens,
                outputTokens,
                currentContextTokens,
                ...(typeof inner.turnIndex === "number" ? { turnIndex: inner.turnIndex } : {}),
                ...(typeof inner.stepIndex === "number" ? { stepIndex: inner.stepIndex } : {}),
                updatedAt:
                  typeof parsed.event.timestamp === "number" ? parsed.event.timestamp : Date.now(),
              });
            }
          } else if (parsed.scope === "durable") {
            const sid = parsed.event?.sessionId;
            const kind = parsed.event?.kind;
            const rawPayloadObj =
              parsed.event?.payload && typeof parsed.event.payload === "object"
                ? (parsed.event.payload as Record<string, unknown>)
                : null;
            if (kind === "web_bundle_updated") {
              const bundleId =
                typeof rawPayloadObj?.bundleId === "string" && rawPayloadObj.bundleId.trim().length > 0
                  ? rawPayloadObj.bundleId.trim()
                  : null;
              void checkHubWebBundleUpdateRef.current?.(hubUrl, {
                trigger: "bootstrap",
                remoteBundleId: bundleId,
              });
              return;
            }
            if (kind === "plugins_updated") {
              dispatchPluginsUpdatedWsEvent(hubUrl, rawPayloadObj);
              return;
            }
            if (kind === "plugin_snapshot_updated") {
              dispatchPluginSnapshotUpdatedWsEvent(hubUrl, rawPayloadObj);
              return;
            }
            if (kind === "collab_room_event") {
              const rawEv = parsed.event as unknown as {
                roomId?: string;
                event?: CollabRoomEvent;
                sessionId?: string;
                payload?: { roomId?: string; event?: CollabRoomEvent };
              };
              const targetRoomId =
                (typeof rawEv?.roomId === "string" && rawEv.roomId) ||
                (typeof rawEv?.payload?.roomId === "string" ? rawEv.payload.roomId : "");
              const roomEvent = rawEv?.event ?? rawEv?.payload?.event;
              if (targetRoomId && roomEvent && typeof roomEvent.type === "string") {
                dispatchCollabRoomWsEvent({
                  roomId: targetRoomId,
                  event: roomEvent,
                  sessionId: sid ?? null,
                });
              }
              return;
            }
            if (kind === "sidechat_updated") {
              dispatchSidechatWsEvent({
                kind,
                sessionId: sid,
                parentSessionId:
                  typeof rawPayloadObj?.parentSessionId === "string"
                    ? rawPayloadObj.parentSessionId
                    : null,
                action: typeof rawPayloadObj?.action === "string" ? rawPayloadObj.action : undefined,
              });
              if (
                typeof rawPayloadObj?.parentSessionId === "string" &&
                typeof rawPayloadObj?.parentActiveSidechatsCount === "number"
              ) {
                setSessions((prev) => applyParentActiveSidechatsCountUpdate(prev, rawPayloadObj));
              }
              pendingScopes.add("sessions");
              durableRefresh.schedule();
              return;
            }
            if (
              (sid?.startsWith("side_") || rawPayloadObj?.edgeKind === "sidechat") &&
              typeof kind === "string"
            ) {
              if (sid) {
                dispatchSidechatWsEvent({
                  kind,
                  sessionId: sid,
                  parentSessionId:
                    typeof rawPayloadObj?.parentSessionId === "string"
                      ? rawPayloadObj.parentSessionId
                      : null,
                });
              }
              if (
                typeof rawPayloadObj?.parentSessionId === "string" &&
                typeof rawPayloadObj?.parentActiveSidechatsCount === "number"
              ) {
                setSessions((prev) => applyParentActiveSidechatsCountUpdate(prev, rawPayloadObj));
              }
            }
            const hydratedDurable = extractHydratableDurableEvent(parsed.event);
            if (hydratedDurable) {
              liveStreamStore.appendHydratedDurableEvent(hydratedDurable);
            } else if (
              sid &&
              (kind === "rollback" ||
                kind === "session_deleted" ||
                kind === "session_rolled_over")
            ) {
              liveStreamStore.clearDurableEvents(sid);
            }
            const classification = classifyDurableWsEvent(parsed.event ?? {});

            for (const scope of classification.scopes) {
              pendingScopes.add(scope);
            }
            if (classification.incrementEventTick) {
              hasSessionEventTickInBatch = true;
              if (sid) {
                pendingEventSessionIds.add(sid);
                latestEventSessionIdInBatch = sid;
              }
            }
            if (classification.incrementWorkstreamEventTick) {
              hasWorkstreamEventTickInBatch = true;
              if (classification.workstreamId) {
                pendingEventWorkstreamIds.add(classification.workstreamId);
                latestEventWorkstreamIdInBatch = classification.workstreamId;
              } else {
                hasWildcardWorkstreamInBatch = true;
              }
            }
            if (classification.incrementCronEventTick) {
              hasCronEventTickInBatch = true;
            }
            if (kind === "cron_updated" || kind === "external_delegation_updated") {
              hasSessionDerivedTriggerInBatch = true;
            }

            if (kind === "session_queue_updated") {
              const rawEvent = parsed.event as unknown as {
                sessionId?: string;
                queue?: SessionQueueState;
                payload?: { sessionId?: string; queue?: SessionQueueState };
              };
              const targetSid =
                sid ||
                (typeof rawEvent?.sessionId === "string" ? rawEvent.sessionId : undefined) ||
                (typeof rawEvent?.payload?.sessionId === "string"
                  ? rawEvent.payload.sessionId
                  : undefined);
              const queueState = rawEvent?.queue ?? rawEvent?.payload?.queue;
              if (targetSid && queueState) {
                dispatchSessionQueueUpdatedEvent({
                  sessionId: targetSid,
                  queue: queueState,
                });
              }
              return;
            }

            if (kind === "session_native_meta") {
              const p = rawPayloadObj;
              const snap = p?.snapshot as ProviderNativeCapabilitiesSnapshot | undefined;
              if (snap && typeof snap.provider === "string") {
                const targetSid =
                  sid || (typeof p?.sessionId === "string" && p.sessionId ? p.sessionId : undefined);
                dispatchSessionNativeMetaEvent({
                  ...(typeof p?.nodeId === "string" ? { nodeId: p.nodeId } : {}),
                  ...(targetSid ? { sessionId: targetSid } : {}),
                  ...(typeof p?.provider === "string" ? { provider: p.provider } : {}),
                  snapshot: snap,
                });
                if (targetSid && snap.currentModeId !== undefined) {
                  setSessions((prev) => {
                    let changed = false;
                    const next = prev.map((s) => {
                      if (s.id !== targetSid) return s;
                      if (s.currentModeId === snap.currentModeId) return s;
                      changed = true;
                      return { ...s, currentModeId: snap.currentModeId };
                    });
                    return changed ? next : prev;
                  });
                }
              }
              return;
            }

            if (kind === "acp_extension" && sid && rawPayloadObj?.kind === "compaction_update") {
              const status = typeof rawPayloadObj.status === "string" ? rawPayloadObj.status : "";
              const tokensBefore =
                typeof rawPayloadObj.tokensBefore === "number"
                  ? rawPayloadObj.tokensBefore
                  : undefined;
              const tokensAfter =
                typeof rawPayloadObj.tokensAfter === "number"
                  ? rawPayloadObj.tokensAfter
                  : undefined;
              const summary =
                typeof rawPayloadObj.summary === "string" ? rawPayloadObj.summary : undefined;
              dispatchCompactionUpdateEvent({
                sessionId: sid,
                status,
                ...(tokensBefore !== undefined ? { tokensBefore } : {}),
                ...(tokensAfter !== undefined ? { tokensAfter } : {}),
                ...(summary !== undefined ? { summary } : {}),
              });
              if (
                status === "completed" &&
                typeof tokensAfter === "number" &&
                Number.isFinite(tokensAfter) &&
                tokensAfter >= 0
              ) {
                setSessions((prev) => {
                  let changed = false;
                  const next = prev.map((s) => {
                    if (s.id !== sid) return s;
                    changed = true;
                    return { ...s, lastTurnContextTokens: Math.trunc(tokensAfter) };
                  });
                  return changed ? next : prev;
                });
              }
            }

            if (kind === "session_metrics_updated" && sid) {
              const p = parsed.event?.payload;
              if (p) {
                setSessions((prev) => {
                  let changed = false;
                  const next = prev.map((s) => {
                    if (s.id !== sid) return s;
                    changed = true;
                    return {
                      ...s,
                      ...(typeof p.totalInputTokens === "number"
                        ? { totalInputTokens: p.totalInputTokens }
                        : {}),
                      ...(typeof p.totalCachedTokens === "number"
                        ? { totalCachedTokens: p.totalCachedTokens }
                        : {}),
                      ...(typeof p.totalOutputTokens === "number"
                        ? { totalOutputTokens: p.totalOutputTokens }
                        : {}),
                      ...(typeof p.lastTurnInputTokens === "number"
                        ? { lastTurnInputTokens: p.lastTurnInputTokens }
                        : {}),
                      ...(p.lastTurnContextTokens !== undefined
                        ? { lastTurnContextTokens: p.lastTurnContextTokens }
                        : {}),
                      ...(typeof p.peakContextTokens === "number"
                        ? { peakContextTokens: p.peakContextTokens }
                        : {}),
                      ...(typeof p.stepCount === "number" ? { stepCount: p.stepCount } : {}),
                    };
                  });
                  return changed ? next : prev;
                });
              }
              return;
            }

            if (kind === "session_title_updated" && sid) {
              const nextTitle = parsed.event?.payload?.title;
              if (typeof nextTitle === "string" || nextTitle === null) {
                setSessions((prev) => {
                  let changed = false;
                  const next = prev.map((s) => {
                    if (s.id !== sid) return s;
                    changed = true;
                    return { ...s, title: nextTitle };
                  });
                  return changed ? next : prev;
                });
              }
              durableRefresh.schedule();
              return;
            }

            if (kind === "session_updated" && sid) {
              const rawMode = rawPayloadObj?.parentWakeupMode;
              if (
                rawMode === "delegated_only" ||
                rawMode === "always" ||
                rawMode === "muted"
              ) {
                const nextMode: "delegated_only" | "always" | "muted" = rawMode;
                setSessions((prev) => {
                  let changed = false;
                  const next = prev.map((s) => {
                    if (s.id !== sid) return s;
                    changed = true;
                    return { ...s, parentWakeupMode: nextMode };
                  });
                  return changed ? next : prev;
                });
              }
              pendingScopes.add("sessions");
              durableRefresh.schedule();
              return;
            }

            if (kind === "plan_update" && sid) {
              const rawPayload = parsed.event?.payload;
              const nextSnapshot: SessionPlanSnapshot | null =
                rawPayload?.removed === true
                  ? null
                  : rawPayload?.snapshot !== undefined
                    ? rawPayload.snapshot
                    : Array.isArray(rawPayload?.entries) && rawPayload.entries.length > 0
                      ? {
                          ...(rawPayload.planId ? { planId: rawPayload.planId } : {}),
                          entries: rawPayload.entries,
                          ...(rawPayload.markdown ? { markdown: rawPayload.markdown } : {}),
                          source: rawPayload.source ?? "acp",
                          turnIndex: parsed.event?.turnIndex ?? 0,
                          updatedAt: parsed.event?.createdAt ?? Date.now(),
                        }
                      : null;
              setSessions((prev) => {
                let changed = false;
                const next = prev.map((s) => {
                  if (s.id !== sid) return s;
                  changed = true;
                  return { ...s, latestPlan: nextSnapshot };
                });
                return changed ? next : prev;
              });
              durableRefresh.schedule();
              return;
            }

            if (kind === "race_updated") {
              const p = parsed.event?.payload as unknown as RaceUpdatedEventDetail | undefined;
              if (p && typeof p.raceId === "string" && p.raceId) {
                dispatchRaceUpdatedEvent(p);
              }
              durableRefresh.schedule();
              return;
            }

            if (kind === "external_delegation_updated") {
              const p = parsed.event?.payload;
              const targetParentId = p?.activeParentSessionId || sid;
              const delegationAncestorSessionIds = Array.isArray(p?.delegationAncestorSessionIds)
                ? p.delegationAncestorSessionIds.filter(
                    (id): id is string => typeof id === "string" && id.trim().length > 0,
                  )
                : undefined;
              dispatchExternalDelegationUpdatedEvent({
                ...(typeof p?.action === "string" ? { action: p.action } : {}),
                ...(p?.delegation ? { delegation: p.delegation } : {}),
                ...(typeof p?.externalDelegationId === "string"
                  ? { externalDelegationId: p.externalDelegationId }
                  : p?.delegation?.id
                    ? { externalDelegationId: p.delegation.id }
                    : {}),
                ...(typeof p?.parentSessionId === "string"
                  ? { parentSessionId: p.parentSessionId }
                  : p?.delegation?.parentSessionId
                    ? { parentSessionId: p.delegation.parentSessionId }
                    : {}),
                ...(targetParentId ? { activeParentSessionId: targetParentId } : {}),
                ...(typeof p?.rootSessionId === "string"
                  ? { rootSessionId: p.rootSessionId }
                  : typeof parsed.event?.rootSessionId === "string"
                    ? { rootSessionId: parsed.event.rootSessionId }
                    : p?.delegation?.rootSessionId
                      ? { rootSessionId: p.delegation.rootSessionId }
                      : {}),
                ...(delegationAncestorSessionIds ? { delegationAncestorSessionIds } : {}),
                ...(p?.workstreamId !== undefined
                  ? { workstreamId: p.workstreamId }
                  : parsed.event?.workstreamId !== undefined
                    ? { workstreamId: parsed.event.workstreamId }
                    : {}),
                ...(p?.parentDerivedState ? { parentDerivedState: p.parentDerivedState } : {}),
                ...(typeof p?.parentActiveDelegationsCount === "number"
                  ? { parentActiveDelegationsCount: p.parentActiveDelegationsCount }
                  : {}),
                ...(Array.isArray(p?.parentActiveDelegationTargets)
                  ? { parentActiveDelegationTargets: p.parentActiveDelegationTargets }
                  : {}),
              });
              if (targetParentId && p?.parentDerivedState) {
                const nextDerived = p.parentDerivedState;
                const nextCount =
                  typeof p.parentActiveDelegationsCount === "number"
                    ? p.parentActiveDelegationsCount
                    : undefined;
                const nextTargets = Array.isArray(p.parentActiveDelegationTargets)
                  ? p.parentActiveDelegationTargets
                  : undefined;
                setSessions((prev) => {
                  let changed = false;
                  const next = prev.map((s) => {
                    if (s.id !== targetParentId) return s;
                    changed = true;
                    return {
                      ...s,
                      derivedState: nextDerived,
                      ...(nextCount !== undefined ? { activeDelegationsCount: nextCount } : {}),
                      ...(nextTargets !== undefined ? { activeDelegationTargets: nextTargets } : {}),
                    };
                  });
                  return changed ? next : prev;
                });
                if (
                  nextDerived === "waiting_delegation" ||
                  nextDerived === "waiting_wakeup" ||
                  nextDerived === "needs_you"
                ) {
                  const parentSess = stateSnapshotRef.current.sessions.find(
                    (s) => s.id === targetParentId,
                  );
                  clearSessionLaneUnseen([targetParentId, parentSess?.logicalLaneId], {
                    onlyStatus: "completed",
                  });
                }
              }
              durableRefresh.schedule();
              return;
            }

            if (sid && (kind === "user_msg" || kind === "child_report" || kind === "tool_call")) {
              if (kind === "user_msg" || kind === "child_report") {
                const startTs = parsed.event?.createdAt ?? Date.now();
                turnStartedAtBySessionRef.current.set(sid, startTs);
                streamRateTrackerRef.current.recordTurnStart(sid, startTs);
                lastNotifiedTurnKeyBySessionRef.current.delete(sid);
                const sessMatch = stateSnapshotRef.current.sessions.find((s) => s.id === sid);
                clearSessionLaneUnseen([sid, sessMatch?.logicalLaneId]);
                const rawText = parsed.event?.payload?.text;
                if (
                  kind === "child_report" ||
                  (typeof rawText === "string" &&
                    (rawText.includes("[SCHEDULED_WAKEUP") ||
                      rawText.includes("[EXTERNAL_DELEGATION_UPDATE]")))
                ) {
                  resumedFromAsyncBySessionRef.current.add(sid);
                }
              } else if (!turnStartedAtBySessionRef.current.has(sid)) {
                turnStartedAtBySessionRef.current.set(sid, Date.now());
              }
            }

            const isTerminalCancel =
              kind === "cancelled" ||
              (kind === "job_state" && parsed.event?.payload?.state === "cancelled");
            const isTerminalError =
              kind === "error" ||
              kind === "turn_error" ||
              (kind === "job_state" &&
                (parsed.event?.payload?.state === "failed" ||
                  parsed.event?.payload?.state === "interrupted_unknown"));
            const isTerminalCompletion =
              kind === "turn_done" || kind === "turn_completed" || kind === "assistant_final";

            if (sid && (isTerminalCompletion || isTerminalError || isTerminalCancel)) {
              // Unconditionally release any pending /compact spinner on terminal turn frames
              // even if a fast provider finished before session.status polled "running".
              dispatchCompactionUpdateEvent({
                sessionId: sid,
                status: "turn_terminated",
              });
            }

            if (sid && (isTerminalCompletion || isTerminalError)) {
              const outcome: "completed" | "error" = isTerminalError ? "error" : "completed";
              const turnIdx =
                typeof parsed.event?.turnIndex === "number" ? parsed.event.turnIndex : null;
              const turnKey = `${outcome}:${turnIdx !== null ? turnIdx : "latest"}`;
              const prevTurnKey = lastNotifiedTurnKeyBySessionRef.current.get(sid);
              const alreadyNotified =
                prevTurnKey === turnKey ||
                (turnIdx === null && Boolean(prevTurnKey?.startsWith(`${outcome}:`)));
              if (!alreadyNotified) {
                const allSessions = stateSnapshotRef.current.sessions;
                const sess = allSessions.find((s) => s.id === sid);
                const currentRoute = routeRef.current;
                const activeRouteSessionId =
                  currentRoute.kind === "session" ? currentRoute.sessionId : null;
                const activeRouteSess = activeRouteSessionId
                  ? allSessions.find((s) => s.id === activeRouteSessionId)
                  : null;
                const isActiveRouteSession = Boolean(
                  activeRouteSessionId &&
                    (activeRouteSessionId === sid ||
                      (sess?.logicalLaneId &&
                        activeRouteSess?.logicalLaneId &&
                        sess.logicalLaneId === activeRouteSess.logicalLaneId)),
                );
                const startedAt =
                  turnStartedAtBySessionRef.current.get(sid) ??
                  (typeof sess?.activeTurnStartedAt === "number" && sess.activeTurnStartedAt > 0
                    ? sess.activeTurnStartedAt
                    : null);
                const durationMs = startedAt ? Math.max(0, Date.now() - startedAt) : 0;
                const resumedFromAsync = resumedFromAsyncBySessionRef.current.has(sid);

                const decision = evaluateBackgroundTurnNotification({
                  outcome,
                  isActiveRouteSession,
                  isDocumentHidden: typeof document !== "undefined" ? document.hidden : false,
                  isTauri: isTauriDesktop(),
                  durationMs,
                  resumedFromAsyncCallback: resumedFromAsync,
                  isDelegatedChild: sess?.edgeKind === "delegation",
                  derivedState: sess?.derivedState,
                  activeDelegationsCount: sess?.activeDelegationsCount,
                  pendingWakeupsCount: sess?.pendingWakeupsCount,
                  pendingAttentionCount: sess?.pendingAttentionCount,
                });

                if (decision.markUnseen) {
                  lastNotifiedTurnKeyBySessionRef.current.set(sid, turnKey);
                  const laneKey = sess?.logicalLaneId?.trim() || sid;
                  markSessionLaneUnseen(laneKey, decision.markUnseen, sid);
                }

                if (decision.shouldToast) {
                  const sessionTitle = sess ? getSessionDisplayTitle(sess) : sid;
                  const toastOpts = {
                    description: sessionTitle.slice(0, 90),
                    action: {
                      label: "立即查看",
                      onClick: () =>
                        void navigateGuardedRef.current({ kind: "session", sessionId: sid }),
                    },
                  };
                  if (outcome === "error") {
                    toast.error(decision.toastTitle, toastOpts);
                  } else {
                    toast.success(decision.toastTitle, toastOpts);
                  }
                }

                if (decision.shouldNativeNotify) {
                  const sessionTitle = sess ? getSessionDisplayTitle(sess) : sid;
                  dispatchPrimaryNativeNotification(
                    isSecondaryWindowRef.current,
                    `Nous · ${decision.toastTitle}`,
                    sessionTitle.slice(0, 120),
                    routeToHash({ kind: "session", sessionId: sid }),
                  );
                }
              }

              if (kind === "turn_done" || isTerminalError) {
                turnStartedAtBySessionRef.current.delete(sid);
                resumedFromAsyncBySessionRef.current.delete(sid);
              }
            } else if (sid && isTerminalCancel) {
              turnStartedAtBySessionRef.current.delete(sid);
              resumedFromAsyncBySessionRef.current.delete(sid);
            }
            if (
              sid &&
              (kind === "usage" ||
                kind === "turn_done" ||
                kind === "assistant_final" ||
                isTerminalError ||
                isTerminalCancel ||
                kind === "session_deleted" ||
                kind === "session_rolled_over")
            ) {
              clearSessionLiveStepUsage(sid);
            }
            if (sid && (kind === "assistant_final" || isTerminalError || isTerminalCancel)) {
              deltaBatcher.flushNow();
              streamRateTrackerRef.current.clearSession(sid);
              liveStreamStore.clearSessionLiveBuffers(sid);
              if (
                streamRateTrackerRef.current.size === 0 &&
                !liveStreamStore.hasAnyLiveTextOrThinking()
              ) {
                stopStreamRateTicker();
              }
            }

            if (kind === "session_rolled_over") {
              const rawPayload = parsed.event?.payload;
              const fromSessionId = rawPayload?.fromSessionId || sid || "";
              const toSessionId =
                rawPayload?.toSessionId || rawPayload?.successorSessionId || "";
              const activeRouteSessionId =
                routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
              if (
                toSessionId &&
                activeRouteSessionId &&
                (sid === activeRouteSessionId || fromSessionId === activeRouteSessionId)
              ) {
                setLiveRolloverEvent({
                  fromSessionId: fromSessionId || activeRouteSessionId,
                  toSessionId,
                  ...(rawPayload?.logicalLaneId ? { logicalLaneId: rawPayload.logicalLaneId } : {}),
                  ...(typeof rawPayload?.generationIndex === "number"
                    ? { generationIndex: rawPayload.generationIndex }
                    : {}),
                  rolloverReason: rawPayload?.rolloverReason ?? rawPayload?.reason ?? null,
                  continuityBrief: rawPayload?.continuityBrief ?? null,
                  ...(typeof rawPayload?.rolloverCount === "number"
                    ? { rolloverCount: rawPayload.rolloverCount }
                    : {}),
                  timestamp: parsed.event?.createdAt ?? Date.now(),
                });
              }
              durableRefresh.schedule();
              return;
            }

            if (kind === "approval_res") {
              dispatchPluginApprovalResolvedWsEvent(rawPayloadObj);
            }

            if (kind === "approval_req") {
              const summary = parsed.event?.payload?.summary || parsed.event?.payload?.toolName || "高危操作";
              const isPluginApproval = Boolean(
                sid?.startsWith("plugin:") || rawPayloadObj?.source === "plugin",
              );
              const approvalTargetRoute: MainRoute =
                sid && !isPluginApproval ? { kind: "session", sessionId: sid } : { kind: "inbox" };
              toast.warning("有新的 L2 操作等待你的审批", {
                description: String(summary).slice(0, 90),
                action: {
                  label: "立即查看",
                  onClick: () => void navigateGuardedRef.current(approvalTargetRoute),
                },
              });
              if (isTauriDesktop() || document.hidden) {
                dispatchPrimaryNativeNotification(
                  isSecondaryWindowRef.current,
                  "Nous · 待你审批 (L2)",
                  String(summary).slice(0, 120),
                  sid && !isPluginApproval
                    ? routeToHash({ kind: "session", sessionId: sid })
                    : "#/inbox",
                );
              }
            } else if (kind === "decision_requested") {
              const payload = parsed.event?.payload;
              const titleText = String(payload?.title || "Bot 需要你做决策");
              const questionText = String(payload?.question || titleText);
              toast.info("Bot 发起结构化决策请求", {
                description: questionText.slice(0, 110),
                action: {
                  label: "立即查看",
                  onClick: () =>
                    void navigateGuardedRef.current(
                      sid ? { kind: "session", sessionId: sid } : { kind: "inbox" },
                    ),
                },
              });
              if (isTauriDesktop() || document.hidden) {
                dispatchPrimaryNativeNotification(
                  isSecondaryWindowRef.current,
                  "Nous · 待你决策",
                  questionText.slice(0, 120),
                  sid ? routeToHash({ kind: "session", sessionId: sid }) : "#/inbox",
                );
              }
            } else if (kind === "browser_takeover_req") {
              setTakeoverEventTick((t) => t + 1);
              const payload = parsed.event?.payload;
              const takeoverId =
                typeof payload?.takeoverId === "string"
                  ? payload.takeoverId
                  : typeof payload?.id === "string"
                    ? payload.id
                    : undefined;
              const targetNodeId = typeof payload?.nodeId === "string" ? payload.nodeId : undefined;
              const targetProfileId =
                typeof payload?.profileId === "string" ? payload.profileId : undefined;
              const targetLeaseId = typeof payload?.leaseId === "string" ? payload.leaseId : undefined;
              const reasonText = String(payload?.reason || "Bot 请求你接管浏览器完成登录或验证");
              if (payload?.origin !== "human_interrupt") {
                toast.warning("Bot 请求你接管浏览器", {
                  description: `${targetProfileId ? `[${targetProfileId}] ` : ""}${reasonText}`.slice(
                    0,
                    110,
                  ),
                  action: {
                    label: "立即接管",
                    onClick: () =>
                      void navigateGuardedRef.current({
                        kind: "browser",
                        ...(targetNodeId ? { nodeId: targetNodeId } : {}),
                        ...(targetProfileId ? { profileId: targetProfileId } : {}),
                        ...(targetLeaseId ? { leaseId: targetLeaseId } : {}),
                        ...(takeoverId ? { takeoverId } : {}),
                        mode: "interactive",
                      }),
                  },
                });
                if (isTauriDesktop() || document.hidden) {
                  dispatchPrimaryNativeNotification(
                    isSecondaryWindowRef.current,
                    "Nous · 浏览器待你接管",
                    `${targetProfileId ? `[${targetProfileId}] ` : ""}${reasonText}`.slice(0, 120),
                    routeToHash({
                      kind: "browser",
                      ...(targetNodeId ? { nodeId: targetNodeId } : {}),
                      ...(targetProfileId ? { profileId: targetProfileId } : {}),
                      ...(targetLeaseId ? { leaseId: targetLeaseId } : {}),
                      ...(takeoverId ? { takeoverId } : {}),
                      mode: "interactive",
                    }),
                  );
                }
              }
            } else if (kind === "browser_takeover_res" || kind === "browser_takeovers_updated") {
              setTakeoverEventTick((t) => t + 1);
            } else if (sid && (kind === "checkpoint" || kind === "rollback")) {
              setSessionCheckpointTickBySession((prev) => ({
                ...prev,
                [sid]: (prev[sid] ?? 0) + 1,
              }));
            }
            durableRefresh.schedule();
          }
        } catch {
          watchdog.noteFrame(null);
        }
      };
    };

    manualWsReconnectRef.current = () => {
      if (closed) return;
      reconnectAttempt = 0;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      activeWatchdog?.stop();
      activeWatchdog = null;
      const prevSocket = ws;
      ws = null;
      prevSocket?.close();
      connect();
    };

    wsHealthActionRef.current = {
      pingOrReconnect: () => {
        if (closed) return;
        if (ws && ws.readyState === WebSocket.OPEN && activeWatchdog) {
          activeWatchdog.sendPingNow();
          return;
        }
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          manualWsReconnectRef.current?.();
        }
      },
    };

    connect();
    return () => {
      closed = true;
      manualWsReconnectRef.current = null;
      wsHealthActionRef.current = null;
      activeWatchdog?.stop();
      activeWatchdog = null;
      durableRefresh.cancel();
      deltaBatcher.cancel();
      stepUsageBatcher.cancel();
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      if (activeWsRef.current === ws) {
        activeWsRef.current = null;
      }
      ws?.close();
    };
  }, [
    hubUrl,
    connState,
    authEpoch,
    setSessions,
    routeRef,
    inspectorOpenRef,
    inspectorChildSessionIdRef,
    navigateGuardedRef,
    refreshAll,
    refreshSessions,
    refreshWorkstreams,
    refreshInbox,
    refreshNodes,
    refreshProjects,
    refreshObservatory,
    ensureStreamRateTicker,
    stopStreamRateTicker,
  ]);

  // Dynamically update `/ws/ui` ephemeral subscription when active session or multi-lane mode changes
  useEffect(() => {
    if (!wsConnected) return;
    const socket = activeWsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const frame: UiWsSubscribeMessage = {
      type: "subscribe",
      activeSessionId: activeSessionId ?? null,
      ephemeralMode,
    };
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      // Ignore transient send error on closing socket
    }
  }, [wsConnected, activeSessionId, ephemeralMode]);

  // Foreground catch-up (`visibilitychange`, `focus`, `online`)
  useEffect(() => {
    if (connState !== "connected") return;

    const runCatchUp = (trigger: "visible" | "focus" | "online") => {
      const now = Date.now();
      const hasActive = stateSnapshotRef.current.sessions.some((s) =>
        isSessionTurnActive(s.status),
      );
      const decision = evaluateForegroundCatchUp({
        trigger,
        now,
        hiddenSince: hiddenSinceRef.current,
        lastFocusCatchUpAt: lastFocusCatchUpAtRef.current,
        hasActiveSession: hasActive,
        wsConnected: wsConnectedRef.current,
      });
      if (trigger === "visible") {
        hiddenSinceRef.current = null;
      }
      lastFocusCatchUpAtRef.current = decision.nextLastFocusAt;
      if (decision.shouldPingOrReconnect) {
        wsHealthActionRef.current?.pingOrReconnect();
      }
      if (decision.shouldRefreshAll) {
        void refreshAll();
      } else if (decision.shouldRefreshSessions) {
        void refreshSessions(undefined, { reloadOnAnyActiveSessionChange: true });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenSinceRef.current = hiddenSinceRef.current ?? Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        runCatchUp("visible");
      }
    };
    const onFocus = () => runCatchUp("focus");
    const onOnline = () => runCatchUp("online");

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, [connState, stateSnapshotRef, refreshAll, refreshSessions]);

  // Low-frequency fallback reconciliation while any session is active
  const hasAnyActiveSession = useMemo(
    () => sessions.some((s) => isSessionTurnActive(s.status)),
    [sessions],
  );

  // Sync imperative 250ms EWMA stream rate ticker with active sessions without causing AppShell re-renders
  useEffect(() => {
    if (hasAnyActiveSession) {
      if (streamRateTrackerRef.current.size > 0) {
        ensureStreamRateTicker();
      }
      return;
    }
    if (!liveStreamStore.hasAnyLiveTextOrThinking()) {
      if (streamRateTrackerRef.current.size > 0) {
        streamRateTrackerRef.current.clearAll();
      }
      liveStreamStore.setStreamRates({});
      stopStreamRateTicker();
    }
  }, [hasAnyActiveSession, ensureStreamRateTicker, stopStreamRateTicker]);
  useEffect(() => {
    if (connState !== "connected" || !hasAnyActiveSession) return;
    const timer = window.setInterval(() => {
      const activeRouteSessionId =
        routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
      if (
        shouldReconcileStaleRunningSessions({
          sessions: stateSnapshotRef.current.sessions,
          activeRouteSessionId,
          lastWsFrameAtBySession: lastSessionWsFrameAtRef.current,
          now: Date.now(),
        })
      ) {
        void refreshSessions(undefined, { reloadOnAnyActiveSessionChange: true });
      }
    }, RUNNING_SESSION_RECONCILE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [connState, hasAnyActiveSession, routeRef, stateSnapshotRef, refreshSessions]);

  const onlineNodes = nodes.filter((n) => n.status === "online").length;

  return {
    wsConnected,
    showWsReconnectBanner,
    onlineNodes,
    clearLiveStepUsage,
    liveRolloverEvent,
    setLiveRolloverEvent,
    eventTick,
    cronEventTick,
    takeoverEventTick,
    lastEventSessionId,
    workstreamEventTick,
    lastEventWorkstreamId,
    reconnectTick,
    sessionCheckpointTickBySession,
    manualWsReconnectRef,
    pruneLiveStateForSessions,
    triggerSessionReload,
    clearLiveStateForHubSwitch,
  };
}
