/**
 * Client-side `/ws/ui` self-healing utilities:
 * 1. Application-level ping/pong heartbeat & half-open TCP socket watchdog
 * 2. Foreground visibility / focus / online catch-up decisions
 * 3. Low-frequency stale running-session reconciliation check
 * 4. Authoritative session reconciliation & stale live streaming map pruning
 */

import type { SessionSummary } from "./api.js";
import { isSessionTurnActive } from "./rollback-ux.js";

export const UI_WS_PING_INTERVAL_MS = 20_000;
export const UI_WS_PONG_TIMEOUT_MS = 10_000;
export const UI_WS_MAX_SILENT_MS = 35_000;
export const FOREGROUND_FOCUS_THROTTLE_MS = 5_000;
export const HIDDEN_CATCHUP_THRESHOLD_MS = 5_000;
export const RUNNING_SESSION_RECONCILE_INTERVAL_MS = 15_000;
export const RUNNING_SESSION_STALE_WS_MS = 15_000;

export const WS_READY_STATE_OPEN = 1;

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface IncomingWsFrameLike {
  type?: unknown;
  scope?: unknown;
  event?: {
    type?: unknown;
    supportsPing?: unknown;
  };
}

export interface WsHeartbeatWatchdogOptions {
  ws: WsLike;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  maxSilentMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  onTimeoutClose?: () => void;
}

export interface WsHeartbeatWatchdog {
  start(): void;
  stop(): void;
  /**
   * Records arrival of any WS frame (updating `lastFrameAt` and clearing pending pong timeout).
   * Returns `true` when the frame is a heartbeat `pong` that the caller should ignore without
   * triggering any UI refresh or `eventTick`.
   */
  noteFrame(parsed?: IncomingWsFrameLike | null): boolean;
  /** Sends an immediate application-level `{"type":"ping"}` if the socket is OPEN. */
  sendPingNow(): boolean;
  getLastFrameAt(): number;
  isAwaitingPong(): boolean;
}

/**
 * Monitors a `/ws/ui` WebSocket for silently half-open TCP connections by sending periodic
 * `{"type":"ping"}` frames and proactively closing the socket if no frame/pong arrives
 * within `pongTimeoutMs` (default 10s) or after `maxSilentMs` (default 35s) of silence.
 *
 * Gracefully degrades on legacy Hubs whose initial `hello` frame omits `supportsPing: true`
 * (still sends pings to refresh server liveness, without spuriously killing healthy idle sockets).
 */
export function createWsHeartbeatWatchdog(
  options: WsHeartbeatWatchdogOptions,
): WsHeartbeatWatchdog {
  const pingIntervalMs = options.pingIntervalMs ?? UI_WS_PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? UI_WS_PONG_TIMEOUT_MS;
  const maxSilentMs = options.maxSilentMs ?? UI_WS_MAX_SILENT_MS;
  const now = options.now ?? (() => Date.now());
  const setIntervalFn =
    options.setIntervalFn ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    options.clearIntervalFn ??
    ((id: ReturnType<typeof setInterval>) => globalThis.clearInterval(id));
  const setTimeoutFn =
    options.setTimeoutFn ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ??
    ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));

  let stopped = true;
  let lastFrameAt = now();
  let awaitingPong = false;
  let pingSentAt: number | null = null;
  let serverSupportsPing = true;
  let pingIntervalId: ReturnType<typeof setInterval> | null = null;
  let pongTimeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearPongTimer = () => {
    if (pongTimeoutId !== null) {
      clearTimeoutFn(pongTimeoutId);
      pongTimeoutId = null;
    }
  };

  const stop = () => {
    stopped = true;
    awaitingPong = false;
    pingSentAt = null;
    if (pingIntervalId !== null) {
      clearIntervalFn(pingIntervalId);
      pingIntervalId = null;
    }
    clearPongTimer();
  };

  const triggerTimeoutClose = () => {
    if (stopped) return;
    stop();
    options.onTimeoutClose?.();
    try {
      options.ws.close(4000, "heartbeat_timeout");
    } catch {
      try {
        options.ws.close();
      } catch {
        // ignore close error on broken socket
      }
    }
  };

  const sendPingNow = (): boolean => {
    if (stopped || options.ws.readyState !== WS_READY_STATE_OPEN) {
      return false;
    }
    const ts = now();
    if (awaitingPong) {
      const sincePing = pingSentAt !== null ? ts - pingSentAt : 0;
      const sinceFrame = ts - lastFrameAt;
      if (serverSupportsPing && (sincePing >= pongTimeoutMs || sinceFrame > maxSilentMs)) {
        triggerTimeoutClose();
        return false;
      }
      return true;
    }

    try {
      options.ws.send(JSON.stringify({ type: "ping" }));
    } catch {
      triggerTimeoutClose();
      return false;
    }

    if (serverSupportsPing) {
      awaitingPong = true;
      pingSentAt = ts;
      clearPongTimer();
      pongTimeoutId = setTimeoutFn(() => {
        pongTimeoutId = null;
        if (stopped || !awaitingPong) return;
        if (options.ws.readyState !== WS_READY_STATE_OPEN) return;
        const sentAt = pingSentAt ?? ts;
        if (lastFrameAt >= sentAt) {
          awaitingPong = false;
          pingSentAt = null;
          return;
        }
        triggerTimeoutClose();
      }, pongTimeoutMs);
    }

    return true;
  };

  const start = () => {
    stop();
    stopped = false;
    lastFrameAt = now();
    pingIntervalId = setIntervalFn(() => {
      if (stopped || options.ws.readyState !== WS_READY_STATE_OPEN) return;
      const ts = now();
      if (serverSupportsPing && pingSentAt !== null && ts - lastFrameAt > maxSilentMs) {
        triggerTimeoutClose();
        return;
      }
      sendPingNow();
    }, pingIntervalMs);
  };

  const noteFrame = (parsed?: IncomingWsFrameLike | null): boolean => {
    lastFrameAt = now();
    awaitingPong = false;
    pingSentAt = null;
    clearPongTimer();

    if (parsed?.type === "pong") {
      serverSupportsPing = true;
      return true;
    }
    if (parsed?.scope === "system" && parsed?.event?.type === "hello") {
      serverSupportsPing = parsed.event.supportsPing === true;
    }
    return false;
  };

  return {
    start,
    stop,
    noteFrame,
    sendPingNow,
    getLastFrameAt: () => lastFrameAt,
    isAwaitingPong: () => awaitingPong,
  };
}

export interface ForegroundCatchUpDecision {
  shouldPingOrReconnect: boolean;
  shouldRefreshSessions: boolean;
  shouldRefreshAll: boolean;
  nextLastFocusAt: number | null;
}

/**
 * Evaluates whether a `visibilitychange` (`visible`), `focus`, or `online` event should
 * probe/reconnect `/ws/ui` and run a catch-up HTTP refresh.
 */
export function evaluateForegroundCatchUp(params: {
  trigger: "visible" | "focus" | "online";
  now: number;
  hiddenSince: number | null;
  lastFocusCatchUpAt: number | null;
  hasActiveSession: boolean;
  wsConnected: boolean;
  focusThrottleMs?: number;
  hiddenThresholdMs?: number;
}): ForegroundCatchUpDecision {
  const focusThrottleMs = params.focusThrottleMs ?? FOREGROUND_FOCUS_THROTTLE_MS;
  const hiddenThresholdMs = params.hiddenThresholdMs ?? HIDDEN_CATCHUP_THRESHOLD_MS;

  if (params.trigger === "online") {
    return {
      shouldPingOrReconnect: true,
      shouldRefreshSessions: false,
      shouldRefreshAll: true,
      nextLastFocusAt: params.now,
    };
  }

  if (params.trigger === "visible") {
    const hiddenMs =
      params.hiddenSince !== null ? Math.max(0, params.now - params.hiddenSince) : 0;
    const wasHiddenLong = hiddenMs >= hiddenThresholdMs;
    const shouldRefreshAll = wasHiddenLong || !params.wsConnected;
    return {
      shouldPingOrReconnect: true,
      shouldRefreshAll,
      shouldRefreshSessions: !shouldRefreshAll && params.hasActiveSession,
      nextLastFocusAt: params.now,
    };
  }

  // trigger === "focus": throttle rapid window focus bursts (including right after visibilitychange)
  if (
    params.lastFocusCatchUpAt !== null &&
    params.now - params.lastFocusCatchUpAt < focusThrottleMs
  ) {
    return {
      shouldPingOrReconnect: false,
      shouldRefreshSessions: false,
      shouldRefreshAll: false,
      nextLastFocusAt: params.lastFocusCatchUpAt,
    };
  }

  const shouldRefreshAll = !params.wsConnected;
  return {
    shouldPingOrReconnect: true,
    shouldRefreshAll,
    shouldRefreshSessions: !shouldRefreshAll && params.hasActiveSession,
    nextLastFocusAt: params.now,
  };
}

/**
 * Returns `true` when at least one session in local UI state appears active
 * (`isSessionTurnActive(s.status)`) AND has not received any `/ws/ui` frame within
 * `staleThresholdMs` (default 15s), indicating a fallback HTTP reconciliation is warranted.
 */
export function shouldReconcileStaleRunningSessions(params: {
  sessions: ReadonlyArray<Pick<SessionSummary, "id" | "status">>;
  activeRouteSessionId: string | null;
  lastWsFrameAtBySession: ReadonlyMap<string, number>;
  now: number;
  staleThresholdMs?: number;
}): boolean {
  const threshold = params.staleThresholdMs ?? RUNNING_SESSION_STALE_WS_MS;
  let hasAnyActive = false;

  for (const s of params.sessions) {
    if (!isSessionTurnActive(s.status)) continue;
    hasAnyActive = true;
    const lastAt = params.lastWsFrameAtBySession.get(s.id) ?? 0;
    if (params.now - lastAt >= threshold) {
      return true;
    }
  }

  if (!hasAnyActive) return false;
  if (params.activeRouteSessionId) {
    const activeRoute = params.sessions.find((s) => s.id === params.activeRouteSessionId);
    if (activeRoute && isSessionTurnActive(activeRoute.status)) {
      const lastAt = params.lastWsFrameAtBySession.get(activeRoute.id) ?? 0;
      return params.now - lastAt >= threshold;
    }
  }
  return false;
}

/**
 * Prunes any session entry from a live streaming map (`liveTextBySession`, `liveThinkingBySession`,
 * `liveStepUsageBySession`) whose authoritative server status in `nextSessions` is NOT active
 * (`!isSessionTurnActive(s.status)`) or which no longer exists.
 * Preserves exact object identity (`prev`) when nothing changed to avoid unnecessary re-renders.
 */
export function pruneInactiveLiveSessionMap<T>(
  prev: Record<string, T>,
  nextSessions: ReadonlyArray<Pick<SessionSummary, "id" | "status">>,
): Record<string, T> {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;

  const activeSessionIds = new Set<string>();
  for (const s of nextSessions) {
    if (isSessionTurnActive(s.status)) {
      activeSessionIds.add(s.id);
    }
  }

  let changed = false;
  const next: Record<string, T> = {};
  for (const key of keys) {
    if (activeSessionIds.has(key)) {
      next[key] = prev[key]!;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

export interface SessionReconciliationResult {
  activeSessionFinished: boolean;
  activeSessionChanged: boolean;
  reloadSessionId: string | null;
}

/**
 * Compares previous vs authoritative refreshed sessions for the currently open session route so
 * `ConversationStage` immediately reloads persisted events when a running turn finishes off-WS
 * (or advances while WS is stale).
 */
export function detectSessionReconciliationChange(params: {
  prevSessions: ReadonlyArray<Pick<SessionSummary, "id" | "status" | "updatedAt" | "latestPlan">>;
  nextSessions: ReadonlyArray<Pick<SessionSummary, "id" | "status" | "updatedAt" | "latestPlan">>;
  activeRouteSessionId: string | null;
  reloadOnAnyActiveSessionChange?: boolean;
}): SessionReconciliationResult {
  const sid = params.activeRouteSessionId;
  if (!sid) {
    return {
      activeSessionFinished: false,
      activeSessionChanged: false,
      reloadSessionId: null,
    };
  }

  const prev = params.prevSessions.find((s) => s.id === sid);
  const next = params.nextSessions.find((s) => s.id === sid);
  if (!next) {
    return {
      activeSessionFinished: false,
      activeSessionChanged: false,
      reloadSessionId: null,
    };
  }

  const wasActive = prev ? isSessionTurnActive(prev.status) : false;
  const isNowActive = isSessionTurnActive(next.status);
  const activeSessionFinished = wasActive && !isNowActive;

  const statusChanged = prev !== undefined && prev.status !== next.status;
  const updatedAtChanged = prev !== undefined && prev.updatedAt !== next.updatedAt;
  const planChanged =
    prev !== undefined &&
    (prev.latestPlan?.updatedAt ?? null) !== (next.latestPlan?.updatedAt ?? null);
  const activeSessionChanged = statusChanged || updatedAtChanged || planChanged;

  const shouldReload =
    activeSessionFinished ||
    (Boolean(params.reloadOnAnyActiveSessionChange) && activeSessionChanged);

  return {
    activeSessionFinished,
    activeSessionChanged,
    reloadSessionId: shouldReload ? sid : null,
  };
}
