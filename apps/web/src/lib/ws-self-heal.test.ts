import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createWsHeartbeatWatchdog,
  detectSessionReconciliationChange,
  evaluateForegroundCatchUp,
  pruneInactiveLiveSessionMap,
  shouldReconcileStaleRunningSessions,
  UI_WS_PING_INTERVAL_MS,
  UI_WS_PONG_TIMEOUT_MS,
  WS_READY_STATE_OPEN,
  type WsLike,
} from "./ws-self-heal.js";

class FakeWs implements WsLike {
  readyState = WS_READY_STATE_OPEN;
  sent: string[] = [];
  closedCalls: Array<{ code?: number; reason?: string }> = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedCalls.push({ code, reason });
    this.readyState = 3; // CLOSED
  }
}

describe("ws-self-heal: /ws/ui heartbeat watchdog, stale live-stream pruning & catch-up", () => {
  it("sends ping every 20s, ignores pong cleanly, and closes half-open socket after 10s pong timeout", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const ws = new FakeWs();
      const onTimeoutClose = vi.fn();

      const watchdog = createWsHeartbeatWatchdog({
        ws,
        now: () => nowMs,
        onTimeoutClose,
      });
      watchdog.start();

      // Server hello with supportsPing: true
      expect(
        watchdog.noteFrame({
          scope: "system",
          event: { type: "hello", supportsPing: true },
        }),
      ).toBe(false);

      // Healthy cycle 1: advance 20s -> ping sent
      nowMs += UI_WS_PING_INTERVAL_MS;
      vi.advanceTimersByTime(UI_WS_PING_INTERVAL_MS);
      expect(ws.sent).toEqual([JSON.stringify({ type: "ping" })]);
      expect(watchdog.isAwaitingPong()).toBe(true);
      expect(ws.closedCalls).toHaveLength(0);

      // Pong arrives 200ms later -> recognized & ignored by caller, cancels pong timeout
      nowMs += 200;
      vi.advanceTimersByTime(200);
      expect(watchdog.noteFrame({ type: "pong" })).toBe(true);
      expect(watchdog.isAwaitingPong()).toBe(false);
      expect(watchdog.getLastFrameAt()).toBe(nowMs);

      // Advance past old pong timeout -> socket stays open
      nowMs += UI_WS_PONG_TIMEOUT_MS;
      vi.advanceTimersByTime(UI_WS_PONG_TIMEOUT_MS);
      expect(ws.closedCalls).toHaveLength(0);
      expect(onTimeoutClose).not.toHaveBeenCalled();

      // Half-open cycle: advance until next 20s ping fires, then blackhole all responses
      const remainingToNextPing = UI_WS_PING_INTERVAL_MS - (200 + UI_WS_PONG_TIMEOUT_MS);
      nowMs += remainingToNextPing;
      vi.advanceTimersByTime(remainingToNextPing);
      expect(ws.sent).toHaveLength(2);
      expect(watchdog.isAwaitingPong()).toBe(true);

      // After 9.9s still waiting
      nowMs += UI_WS_PONG_TIMEOUT_MS - 100;
      vi.advanceTimersByTime(UI_WS_PONG_TIMEOUT_MS - 100);
      expect(ws.closedCalls).toHaveLength(0);

      // At 10.0s with no pong/frame -> proactively closes half-open socket!
      nowMs += 100;
      vi.advanceTimersByTime(100);
      expect(onTimeoutClose).toHaveBeenCalledTimes(1);
      expect(ws.closedCalls).toHaveLength(1);
      expect(ws.readyState).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pong timeout when any normal WS event arrives before pong, and respects legacy Hub hello", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 2_000_000;
      const ws = new FakeWs();
      const watchdog = createWsHeartbeatWatchdog({
        ws,
        now: () => nowMs,
      });
      watchdog.start();

      // Proactive ping -> normal durable event arrives 1s later -> keeps socket alive
      expect(watchdog.sendPingNow()).toBe(true);
      nowMs += 1_000;
      vi.advanceTimersByTime(1_000);
      expect(watchdog.noteFrame({ scope: "durable", event: { type: "usage" } })).toBe(false);
      expect(watchdog.isAwaitingPong()).toBe(false);

      nowMs += UI_WS_PONG_TIMEOUT_MS + 1_000;
      vi.advanceTimersByTime(UI_WS_PONG_TIMEOUT_MS + 1_000);
      expect(ws.closedCalls).toHaveLength(0);

      // Legacy Hub hello without supportsPing -> sends pings without falsely killing idle socket
      const legacyWs = new FakeWs();
      const legacyWatchdog = createWsHeartbeatWatchdog({
        ws: legacyWs,
        now: () => nowMs,
      });
      legacyWatchdog.start();
      legacyWatchdog.noteFrame({ scope: "system", event: { type: "hello" } });
      nowMs += UI_WS_PING_INTERVAL_MS + UI_WS_PONG_TIMEOUT_MS + 20_000;
      vi.advanceTimersByTime(UI_WS_PING_INTERVAL_MS + UI_WS_PONG_TIMEOUT_MS + 20_000);
      expect(legacyWs.sent.length).toBeGreaterThanOrEqual(2);
      expect(legacyWs.closedCalls).toHaveLength(0);
      legacyWatchdog.stop();
      watchdog.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes stale liveText, liveThinking, and liveStepUsage for non-active sessions while keeping active ones", () => {
    const prevLiveText: Record<string, string> = {
      sess_done: "partial frozen response...",
      sess_running: "actively streaming...",
      sess_paused: "paused partial",
      sess_deleted: "orphan partial",
    };
    const prevLiveThinking: Record<string, string> = {
      sess_done: "thinking...",
      sess_running: "still thinking...",
    };

    const nextSessions = [
      { id: "sess_done", status: "idle" },
      { id: "sess_running", status: "running" },
      { id: "sess_paused", status: "paused" },
    ];

    const prunedText = pruneInactiveLiveSessionMap(prevLiveText, nextSessions);
    expect(prunedText).toEqual({ sess_running: "actively streaming..." });

    const prunedThinking = pruneInactiveLiveSessionMap(prevLiveThinking, nextSessions);
    expect(prunedThinking).toEqual({ sess_running: "still thinking..." });

    // Preserves object identity when all keys remain active (no unnecessary React re-render)
    const activeOnly = { sess_running: "still streaming" };
    expect(pruneInactiveLiveSessionMap(activeOnly, nextSessions)).toBe(activeOnly);

    // Empty map stays identical reference
    const empty: Record<string, string> = {};
    expect(pruneInactiveLiveSessionMap(empty, nextSessions)).toBe(empty);
  });

  it("detects active route session transition from running to idle and stale-poll updates for reload", () => {
    const prevSessions = [
      { id: "sess_1", status: "running", updatedAt: 1000, latestPlan: null },
      { id: "sess_2", status: "idle", updatedAt: 900, latestPlan: null },
    ];
    const finishedSessions = [
      { id: "sess_1", status: "idle", updatedAt: 2000, latestPlan: null },
      { id: "sess_2", status: "idle", updatedAt: 900, latestPlan: null },
    ];

    // Active route session finished off-WS -> MUST trigger reload even without reloadOnAnyActiveSessionChange
    const finished = detectSessionReconciliationChange({
      prevSessions,
      nextSessions: finishedSessions,
      activeRouteSessionId: "sess_1",
    });
    expect(finished).toEqual({
      activeSessionFinished: true,
      activeSessionChanged: true,
      reloadSessionId: "sess_1",
    });

    // Different session route open -> no spurious reload
    const otherRoute = detectSessionReconciliationChange({
      prevSessions,
      nextSessions: finishedSessions,
      activeRouteSessionId: "sess_2",
    });
    expect(otherRoute.reloadSessionId).toBeNull();

    // Still running, updatedAt advanced: only reloads when reloadOnAnyActiveSessionChange is enabled
    const progressedSessions = [
      { id: "sess_1", status: "running", updatedAt: 1500, latestPlan: null },
    ];
    expect(
      detectSessionReconciliationChange({
        prevSessions,
        nextSessions: progressedSessions,
        activeRouteSessionId: "sess_1",
        reloadOnAnyActiveSessionChange: false,
      }).reloadSessionId,
    ).toBeNull();
    expect(
      detectSessionReconciliationChange({
        prevSessions,
        nextSessions: progressedSessions,
        activeRouteSessionId: "sess_1",
        reloadOnAnyActiveSessionChange: true,
      }).reloadSessionId,
    ).toBe("sess_1");
  });

  it("evaluates visibilitychange, focus throttling, online catch-up, and stale running-session reconciliation", () => {
    // 1. Returning visible after >5s hidden -> ping/reconnect + refreshAll
    const longHidden = evaluateForegroundCatchUp({
      trigger: "visible",
      now: 100_000,
      hiddenSince: 90_000,
      lastFocusCatchUpAt: null,
      hasActiveSession: false,
      wsConnected: true,
    });
    expect(longHidden).toMatchObject({
      shouldPingOrReconnect: true,
      shouldRefreshAll: true,
      shouldRefreshSessions: false,
      nextLastFocusAt: 100_000,
    });

    // 2. Returning visible after <5s hidden with an active running session -> ping + refreshSessions
    const shortHiddenRunning = evaluateForegroundCatchUp({
      trigger: "visible",
      now: 100_000,
      hiddenSince: 98_000,
      lastFocusCatchUpAt: null,
      hasActiveSession: true,
      wsConnected: true,
    });
    expect(shortHiddenRunning).toMatchObject({
      shouldPingOrReconnect: true,
      shouldRefreshAll: false,
      shouldRefreshSessions: true,
    });

    // 3. Focus burst within 5s throttle window -> suppressed cleanly
    const throttledFocus = evaluateForegroundCatchUp({
      trigger: "focus",
      now: 102_000,
      hiddenSince: null,
      lastFocusCatchUpAt: 100_000,
      hasActiveSession: true,
      wsConnected: true,
    });
    expect(throttledFocus).toMatchObject({
      shouldPingOrReconnect: false,
      shouldRefreshAll: false,
      shouldRefreshSessions: false,
      nextLastFocusAt: 100_000,
    });

    // 4. Focus after >= 5s while running -> ping + refreshSessions
    const allowedFocus = evaluateForegroundCatchUp({
      trigger: "focus",
      now: 106_000,
      hiddenSince: null,
      lastFocusCatchUpAt: 100_000,
      hasActiveSession: true,
      wsConnected: true,
    });
    expect(allowedFocus).toMatchObject({
      shouldPingOrReconnect: true,
      shouldRefreshAll: false,
      shouldRefreshSessions: true,
      nextLastFocusAt: 106_000,
    });

    // 5. Window online event -> ping/reconnect + refreshAll
    const online = evaluateForegroundCatchUp({
      trigger: "online",
      now: 107_000,
      hiddenSince: null,
      lastFocusCatchUpAt: 106_000,
      hasActiveSession: false,
      wsConnected: false,
    });
    expect(online).toMatchObject({
      shouldPingOrReconnect: true,
      shouldRefreshAll: true,
      shouldRefreshSessions: false,
    });

    // 6. Stale running-session 15s fallback check
    const recentFrames = new Map<string, number>([["sess_run", 95_000]]);
    expect(
      shouldReconcileStaleRunningSessions({
        sessions: [{ id: "sess_run", status: "running" }],
        activeRouteSessionId: "sess_run",
        lastWsFrameAtBySession: recentFrames,
        now: 100_000,
      }),
    ).toBe(false);

    expect(
      shouldReconcileStaleRunningSessions({
        sessions: [{ id: "sess_run", status: "running" }],
        activeRouteSessionId: "sess_run",
        lastWsFrameAtBySession: recentFrames,
        now: 110_000, // 15s elapsed with no WS frame
      }),
    ).toBe(true);

    // Idle sessions never trigger stale-running fallback
    expect(
      shouldReconcileStaleRunningSessions({
        sessions: [{ id: "sess_idle", status: "idle" }],
        activeRouteSessionId: "sess_idle",
        lastWsFrameAtBySession: new Map(),
        now: 500_000,
      }),
    ).toBe(false);
  });

  it("App.tsx wires heartbeat watchdog, reconnect/Hub-switch pruning, visibility/focus/online, and 15s fallback", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const appSrc = [
      readFileSync(join(dir, "..", "App.tsx"), "utf8"),
      readFileSync(join(dir, "..", "hooks", "useHubWebSocket.ts"), "utf8"),
      readFileSync(join(dir, "..", "hooks", "useHubConnection.ts"), "utf8"),
    ].join("\n");

    expect(appSrc).toContain("createWsHeartbeatWatchdog");
    expect(appSrc).toContain("pruneInactiveLiveSessionMap");
    expect(appSrc).toContain("detectSessionReconciliationChange");
    expect(appSrc).toContain("evaluateForegroundCatchUp");
    expect(appSrc).toContain("shouldReconcileStaleRunningSessions");
    expect(appSrc).toContain('document.addEventListener("visibilitychange"');
    expect(appSrc).toContain('window.addEventListener("focus"');
    expect(appSrc).toContain('window.addEventListener("online"');
    // Reconnect reset + shared clearLiveStateForHubSwitch() invoked on BOTH warm & cold Hub switch = 3 full resets
    expect(appSrc.match(/setLiveTextBySession\(\{\}\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(appSrc.match(/setLiveThinkingBySession\(\{\}\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(appSrc.match(/onClearLiveOnHubSwitchRef\.current\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
