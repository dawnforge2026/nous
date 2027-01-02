import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  CronJobRecord,
  fetchHubBootstrap,
  InboxPayload,
  NodeSummary,
  ObservatoryOverview,
  ProjectSummary,
  SessionSummary,
  SkillDraftRecord,
  WorkstreamSummary,
} from "./lib/api.js";
import type { MainRoute } from "./lib/app-routing.js";

type HubBootstrapResponse = Awaited<ReturnType<typeof fetchHubBootstrap>>;

// ---------------------------------------------------------------------------
// Minimal deterministic React hooks harness (pure Node Vitest, zero DOM deps)
// ---------------------------------------------------------------------------
interface HookRuntime {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: readonly unknown[] | undefined }>;
  effects: Array<{ deps: readonly unknown[] | undefined; cleanup?: () => void }>;
  pendingEffects: Array<() => void>;
  stateCursor: number;
  refCursor: number;
  cbCursor: number;
  effectCursor: number;
  dirty: boolean;
}

const runtime: HookRuntime = {
  states: [],
  refs: [],
  callbacks: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  cbCursor: 0,
  effectCursor: 0,
  dirty: false,
};

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHookRuntime(): void {
  for (const eff of runtime.effects) {
    eff.cleanup?.();
  }
  runtime.states = [];
  runtime.refs = [];
  runtime.callbacks = [];
  runtime.effects = [];
  runtime.pendingEffects = [];
  runtime.stateCursor = 0;
  runtime.refCursor = 0;
  runtime.cbCursor = 0;
  runtime.effectCursor = 0;
  runtime.dirty = false;
}

vi.mock("react", () => ({
  useState: <T,>(initial: T | (() => T)) => {
    const idx = runtime.stateCursor++;
    if (!(idx in runtime.states)) {
      runtime.states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = runtime.states[idx] as T;
      const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, value)) {
        runtime.states[idx] = value;
        runtime.dirty = true;
      }
    };
    return [runtime.states[idx] as T, setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = runtime.refCursor++;
    if (!(idx in runtime.refs)) {
      runtime.refs[idx] = { current: initial };
    }
    return runtime.refs[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
    const idx = runtime.cbCursor++;
    const existing = runtime.callbacks[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      runtime.callbacks[idx] = { fn, deps };
    }
    return runtime.callbacks[idx]!.fn as T;
  },
  useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = runtime.effectCursor++;
    const existing = runtime.effects[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      runtime.pendingEffects.push(() => {
        existing?.cleanup?.();
        const cleanup = fn();
        runtime.effects[idx] = {
          deps,
          cleanup: typeof cleanup === "function" ? cleanup : undefined,
        };
      });
    }
  },
}));

const toastSpies = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: toastSpies,
}));

const apiMocks = vi.hoisted(() => {
  let activeToken: string | null = null;
  let persistedUrl: string | null = null;

  class MockHubApiError extends Error {
    public readonly status: number;
    constructor(status: number, message: string) {
      super(message);
      this.name = "HubApiError";
      this.status = status;
    }
  }

  return {
    MockHubApiError,
    getActiveToken: () => activeToken,
    reset() {
      activeToken = null;
      persistedUrl = null;
      this.fetchHubBootstrap.mockReset();
      this.fetchSyncDelta.mockReset();
      this.hubFetch.mockReset();
      this.authenticateHubSession.mockReset();
      this.logoutHubSession.mockReset();
      this.savePersistedHubUrl.mockClear();
      this.saveSavedHub.mockClear();
      this.setHubApiToken.mockClear();
    },
    defaultHubBaseUrl: vi.fn(() => "http://hub-a.test"),
    deriveHubDisplayName: vi.fn((url: string) => url.replace(/^https?:\/\//, "")),
    fetchHubBootstrap: vi.fn(),
    fetchSyncDelta: vi.fn(),
    getHubApiToken: vi.fn(() => activeToken),
    setHubApiToken: vi.fn((tok: string | null) => {
      activeToken = tok;
    }),
    hubFetch: vi.fn(),
    isCrossOriginHub: vi.fn(() => true),
    loadPersistedHubUrl: vi.fn(() => persistedUrl),
    savePersistedHubUrl: vi.fn((url: string) => {
      persistedUrl = url;
    }),
    loadSavedHubs: vi.fn(() => []),
    saveSavedHub: vi.fn(
      (bookmark: {
        id?: string;
        name: string;
        hubUrl: string;
        profile?: string;
        lastConnectedAt?: number;
      }) => [bookmark],
    ),
    authenticateHubSession: vi.fn(async (_url: string, token: string) => token),
    logoutHubSession: vi.fn(async () => undefined),
  };
});

vi.mock("./lib/api.js", () => ({
  HubApiError: apiMocks.MockHubApiError,
  authenticateHubSession: apiMocks.authenticateHubSession,
  defaultHubBaseUrl: apiMocks.defaultHubBaseUrl,
  deriveHubDisplayName: apiMocks.deriveHubDisplayName,
  fetchHubBootstrap: apiMocks.fetchHubBootstrap,
  fetchPlugins: vi.fn(async () => ({ plugins: [], pluginsDir: "", generatedAt: 0 })),
  fetchSyncDelta: apiMocks.fetchSyncDelta,
  getHubApiToken: apiMocks.getHubApiToken,
  hubFetch: apiMocks.hubFetch,
  isCrossOriginHub: apiMocks.isCrossOriginHub,
  loadPersistedHubUrl: apiMocks.loadPersistedHubUrl,
  loadSavedHubs: apiMocks.loadSavedHubs,
  logoutHubSession: apiMocks.logoutHubSession,
  savePersistedHubUrl: apiMocks.savePersistedHubUrl,
  saveSavedHub: apiMocks.saveSavedHub,
  setHubApiToken: apiMocks.setHubApiToken,
}));

vi.mock("./lib/tauri-bridge.js", () => ({
  confirmWebBundleBoot: vi.fn(async () => null),
  getDesktopRuntimeInfo: vi.fn(async () => null),
  getLocalProfileCredentials: vi.fn(async () => null),
  getWebBundleStatus: vi.fn(async () => null),
  isTauriDesktop: vi.fn(() => false),
  loadHubCredential: vi.fn(async () => null),
  saveHubCredential: vi.fn(async () => ({ ok: true })),
  subscribeNativeProfileSwitch: vi.fn(() => () => {}),
  syncHubWebBundle: vi.fn(async () => ({ updated: false, reloaded: false, message: "" })),
}));

import {
  filterMainSessions,
  isSidechatSession,
  useHubConnection,
} from "./hooks/useHubConnection.js";
import { resolveActiveSessionWakeup } from "./components/conversation/helpers.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeInbox(totalCount: number, hubLabel: string): InboxPayload {
  return {
    generatedAt: Date.now(),
    pendingApprovals: [],
    pendingDrafts: [],
    pendingTakeovers: [],
    offlineNodes: [{ id: `node_${hubLabel}`, name: hubLabel } as unknown as NodeSummary],
    failedJobs: [],
    totalCount,
  };
}

function makeSession(id: string, title: string): SessionSummary {
  return {
    id,
    botId: "bot-1",
    nodeId: "node-1",
    title,
    provider: "mock-acp",
    model: "mock-m1",
    effort: "medium",
    generation: 1,
    status: "idle",
    derivedState: "idle",
    turnCount: 1,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

function makeBootstrap(
  hubLabel: string,
  latestSyncSeq?: number,
  extra?: Partial<HubBootstrapResponse>,
): HubBootstrapResponse {
  return {
    authenticated: true,
    ...(latestSyncSeq !== undefined ? { latestSyncSeq } : {}),
    nodes: [{ id: `node_${hubLabel}`, name: `Node ${hubLabel}` } as unknown as NodeSummary],
    bots: [{ id: `bot_${hubLabel}`, name: `Bot ${hubLabel}` } as unknown as BotSummary],
    sessions: [makeSession(`sess_${hubLabel}`, `Session ${hubLabel}`)],
    projects: [{ id: `proj_${hubLabel}`, name: `Project ${hubLabel}` } as unknown as ProjectSummary],
    workstreams: [{ id: `ws_${hubLabel}`, title: `WS ${hubLabel}` } as unknown as WorkstreamSummary],
    inbox: makeInbox(1, hubLabel),
    ...extra,
  };
}

function makeSecondary(hubLabel: string): {
  overview: ObservatoryOverview;
  drafts: SkillDraftRecord[];
  jobs: CronJobRecord[];
} {
  return {
    overview: { generatedAt: Date.now(), totalSessions: hubLabel === "B" ? 42 : 7 } as unknown as ObservatoryOverview,
    drafts: [{ id: `draft_${hubLabel}` } as unknown as SkillDraftRecord],
    jobs: [{ id: `cron_${hubLabel}` } as unknown as CronJobRecord],
  };
}

function mountUseHubConnection(opts?: {
  confirmLeaveUnsavedDrafts?: (next?: MainRoute) => Promise<boolean>;
}) {
  let route: MainRoute = { kind: "inbox" };
  const routeRef: { current: MainRoute } = { current: route };
  const setRoute = (next: MainRoute | ((prev: MainRoute) => MainRoute)) => {
    route = typeof next === "function" ? next(route) : next;
    routeRef.current = route;
  };
  const hasInitialRoutedRef = { current: false };
  const setHubSwitcherOpen = vi.fn();
  const confirmLeaveUnsavedDrafts = vi.fn(
    opts?.confirmLeaveUnsavedDrafts ?? (async () => true),
  );
  const hasUnsavedDrafts = vi.fn(() => false);
  const onPruneLiveForSessionsRef = { current: vi.fn() };
  const onTriggerSessionReloadRef = { current: vi.fn() };
  const onClearLiveOnHubSwitchRef = { current: vi.fn() };

  let current!: ReturnType<typeof useHubConnection>;

  const renderOnce = () => {
    runtime.stateCursor = 0;
    runtime.refCursor = 0;
    runtime.cbCursor = 0;
    runtime.effectCursor = 0;
    runtime.dirty = false;
    current = useHubConnection({
      route,
      routeRef,
      setRoute,
      hasInitialRoutedRef,
      setHubSwitcherOpen,
      confirmLeaveUnsavedDrafts,
      hasUnsavedDrafts,
      onPruneLiveForSessionsRef,
      onTriggerSessionReloadRef,
      onClearLiveOnHubSwitchRef,
    });
    const effects = runtime.pendingEffects.splice(0);
    for (const runEffect of effects) {
      runEffect();
    }
  };

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
      if (runtime.dirty || runtime.pendingEffects.length > 0) {
        renderOnce();
      }
    }
    renderOnce();
  };

  renderOnce();

  return {
    get state() {
      renderOnce();
      return current;
    },
    flush,
    confirmLeaveUnsavedDrafts,
    setHubSwitcherOpen,
    onClearLiveOnHubSwitchRef,
  };
}

function stubDefaultSecondaryResponses() {
  apiMocks.hubFetch.mockImplementation(async (base: string, path: string) => {
    const label = base.includes("hub-b") ? "B" : "A";
    const sec = makeSecondary(label);
    if (path === "/api/v1/observatory?range=7d") return sec.overview;
    if (path === "/api/v1/drafts") return { drafts: sec.drafts };
    if (path === "/api/v1/cron") return { jobs: sec.jobs };
    throw new Error(`Unexpected hubFetch ${base}${path}`);
  });
}

describe("useHubConnection: Cross-Hub Isolation, Unsaved Draft Guard, Auth & Warm 401 Rollback", () => {
  beforeEach(() => {
    resetHookRuntime();
    apiMocks.reset();
    toastSpies.success.mockClear();
    toastSpies.error.mockClear();
    toastSpies.warning.mockClear();
    toastSpies.info.mockClear();
  });

  it("fences in-flight refreshSessions, refreshInbox & un-sequenced refreshAll across Hub switch and handleDisconnect", async () => {
    const bootA = makeBootstrap("A");
    const bootB = makeBootstrap("B");
    const staleSessionsDeferred = createDeferred<{ sessions: SessionSummary[] }>();
    const staleInboxDeferred = createDeferred<InboxPayload>();
    const staleRefreshAllDeferred = createDeferred<HubBootstrapResponse>();

    let bootstrapCallsA = 0;
    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") {
        bootstrapCallsA += 1;
        if (bootstrapCallsA === 1) return bootA;
        return await staleRefreshAllDeferred.promise;
      }
      if (base === "http://hub-b.test") {
        return bootB;
      }
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });

    apiMocks.hubFetch.mockImplementation(async (base: string, path: string) => {
      if (base === "http://hub-a.test" && path === "/api/v1/sessions") {
        return await staleSessionsDeferred.promise;
      }
      if (base === "http://hub-a.test" && path === "/api/v1/inbox") {
        return await staleInboxDeferred.promise;
      }
      const label = base.includes("hub-b") ? "B" : "A";
      const sec = makeSecondary(label);
      if (path === "/api/v1/observatory?range=7d") return sec.overview;
      if (path === "/api/v1/drafts") return { drafts: sec.drafts };
      if (path === "/api/v1/cron") return { jobs: sec.jobs };
      throw new Error(`Unexpected hubFetch: ${base}${path}`);
    });

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_A"]);

    // 1. Start in-flight Hub A refreshes (omitting switchSeq, like WS/polling callers)
    const pSessions = harness.state.refreshSessions();
    const pInbox = harness.state.refreshInbox();
    const pRefreshAll = harness.state.refreshAll();

    // 2. Switch to Hub B while Hub A requests are still in-flight
    const switched = await harness.state.handleUpdateHubUrl("http://hub-b.test");
    await harness.flush();
    expect(switched).toBe(true);
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_B"]);

    // 3. Now resolve all stale Hub A responses — NONE may overwrite Hub B state!
    staleSessionsDeferred.resolve({ sessions: [makeSession("sess_STALE_A", "Stale A")] });
    staleInboxDeferred.resolve(makeInbox(99, "STALE_A"));
    staleRefreshAllDeferred.resolve({
      ...bootA,
      sessions: [makeSession("sess_RESURRECT_A", "Resurrect A")],
    });
    const refreshAllOutcome = await pRefreshAll;
    await Promise.all([pSessions, pInbox]);
    await harness.flush();

    expect(refreshAllOutcome).toBe("aborted");
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_B"]);
    expect(harness.state.inbox?.totalCount).toBe(1);
    expect(harness.state.inbox?.offlineNodes[0]?.id).toBe("node_B");

    // 4. Disconnect resurrection guard: start an un-sequenced refreshAll on Hub B, then disconnect
    const disconnectDeferred = createDeferred<HubBootstrapResponse>();
    apiMocks.fetchHubBootstrap.mockImplementationOnce(async () => await disconnectDeferred.promise);
    const inFlightBeforeDisconnect = harness.state.refreshAll();
    await harness.state.handleDisconnect();
    await harness.flush();
    expect(harness.state.connState).toBe("auth_required");

    disconnectDeferred.resolve(bootB);
    expect(await inFlightBeforeDisconnect).toBe("aborted");
    await harness.flush();
    // Connection MUST stay auth_required — never resurrected to connected!
    expect(harness.state.connState).toBe("auth_required");
  });

  it("cancels Hub switch cleanly in performHubSwitch when confirmLeaveUnsavedDrafts returns false", async () => {
    apiMocks.fetchHubBootstrap.mockResolvedValue(makeBootstrap("A"));
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection({
      confirmLeaveUnsavedDrafts: async () => false,
    });
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");

    const bootstrapCountBefore = apiMocks.fetchHubBootstrap.mock.calls.length;
    const switched = await harness.state.handleUpdateHubUrl("http://hub-b.test");
    await harness.flush();

    expect(switched).toBe(false);
    expect(harness.confirmLeaveUnsavedDrafts).toHaveBeenCalledTimes(1);
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(apiMocks.fetchHubBootstrap).toHaveBeenCalledTimes(bootstrapCountBefore);
    expect(harness.onClearLiveOnHubSwitchRef.current).not.toHaveBeenCalled();
  });

  it("updates hubUrlRef before refreshSecondaryAsync in handleSubmitAuth so secondary data loads for a new Hub URL", async () => {
    // Initial boot on Hub A fails with 401 so user logs in to a DIFFERENT Hub B via ConnectHubScreen
    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") {
        throw new apiMocks.MockHubApiError(401, "Auth required");
      }
      if (base === "http://hub-b.test") {
        return makeBootstrap("B");
      }
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.connState).toBe("auth_required");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");

    await harness.state.handleSubmitAuth("http://hub-b.test///", "tok-hub-b", {
      rememberCredential: false,
      label: "Hub B",
    });
    await harness.flush();

    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_B"]);
    // Secondary data (overview, drafts, cronJobs) from Hub B MUST be committed (not dropped!)
    expect((harness.state.overview as unknown as { totalSessions?: number })?.totalSessions).toBe(42);
    expect(harness.state.drafts.map((d) => d.id)).toEqual(["draft_B"]);
    expect(harness.state.cronJobs.map((c) => c.id)).toEqual(["cron_B"]);
    expect(harness.onClearLiveOnHubSwitchRef.current).toHaveBeenCalledTimes(1);
    expect(apiMocks.getActiveToken()).toBe("tok-hub-b");
  });

  it("rolls back cleanly to prior connected Hub on warm-path 401 revalidation instead of contradicting toast with auth_required", async () => {
    const bootA = makeBootstrap("A");
    const bootB = makeBootstrap("B");
    let hubBShould401 = false;

    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") return bootA;
      if (base === "http://hub-b.test") {
        if (hubBShould401) {
          throw new apiMocks.MockHubApiError(401, "Token expired");
        }
        return bootB;
      }
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.connState).toBe("connected");

    // Populate Hub B in warm cache, then switch back to Hub A so BOTH Hub A and Hub B are cached
    expect(await harness.state.handleUpdateHubUrl("http://hub-b.test")).toBe(true);
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-b.test");

    expect(await harness.state.handleUpdateHubUrl("http://hub-a.test")).toBe(true);
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_A"]);

    // Now expire Hub B's token (401) and switch via warm path from connected Hub A -> cached Hub B
    hubBShould401 = true;
    toastSpies.error.mockClear();
    const ok = await harness.state.handleUpdateHubUrl("http://hub-b.test");
    await harness.flush();

    expect(ok).toBe(false);
    // Prior Hub A connection MUST be cleanly restored (matching the toast!), NOT stranded in auth_required
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_A"]);
    expect(harness.state.nodes.map((n) => n.id)).toEqual(["node_A"]);
    expect(toastSpies.error).toHaveBeenCalledTimes(1);
    expect(String(toastSpies.error.mock.calls[0]?.[0])).toContain("已保留当前在线连接");
  });

  it("seeds appliedSyncSeq from bootstrap.latestSyncSeq and NEVER lets noteSyncSeq pre-advance fetchSyncDelta cursor", async () => {
    const waitingSession: SessionSummary = {
      ...makeSession("sess_wakeup", "Wakeup Session"),
      derivedState: "waiting_wakeup",
      pendingWakeupsCount: 1,
      nextWakeupAt: Date.now() + 60_000,
    };
    const clearedSession: SessionSummary = {
      ...makeSession("sess_wakeup", "Wakeup Session"),
      derivedState: "idle",
      pendingWakeupsCount: 0,
      nextWakeupAt: null,
    };

    const bootA: HubBootstrapResponse = {
      ...makeBootstrap("A", 10),
      sessions: [waitingSession],
    };
    apiMocks.fetchHubBootstrap.mockResolvedValue(bootA);
    stubDefaultSecondaryResponses();

    apiMocks.fetchSyncDelta.mockImplementation(async (_base: string, afterSyncSeq: number) => {
      if (afterSyncSeq === 10) {
        return {
          reset: false,
          latestSyncSeq: 12,
          hasMore: false,
          upserts: {
            bots: [],
            nodes: [],
            sessions: [clearedSession],
            workstreams: [],
          },
          deletes: [],
          inbox: null,
        };
      }
      return {
        reset: false,
        latestSyncSeq: afterSyncSeq,
        hasMore: false,
        upserts: {
          bots: [],
          nodes: [],
          sessions: [],
          workstreams: [],
        },
        deletes: [],
        inbox: null,
      };
    });

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.sessions[0]?.derivedState).toBe("waiting_wakeup");
    expect(harness.state.sessions[0]?.pendingWakeupsCount).toBe(1);

    // Simulate incoming `/ws/ui` hello & durable frames reporting post-mutation syncSeq = 12 BEFORE delta fetch!
    harness.state.noteSyncSeq(11);
    harness.state.noteSyncSeq(12);

    let appliedSummary: { sessionUpsertCount: number; sessionDeleteCount: number } | null = null;
    const outcome = await harness.state.applySyncDelta(undefined, {
      onAppliedSummary: (summary) => {
        appliedSummary = summary;
      },
    });
    await harness.flush();

    expect(outcome).toBe("applied");
    // CRITICAL INVARIANT: fetchSyncDelta MUST have been called with seeded applied cursor 10, NOT 12!
    expect(apiMocks.fetchSyncDelta).toHaveBeenCalledTimes(1);
    expect(apiMocks.fetchSyncDelta).toHaveBeenCalledWith("http://hub-a.test", 10, { limit: 200 });
    expect(appliedSummary).toEqual({ sessionUpsertCount: 1, sessionDeleteCount: 0 });
    // Session derivedState transitioned cleanly from waiting_wakeup -> idle
    expect(harness.state.sessions[0]?.derivedState).toBe("idle");
    expect(harness.state.sessions[0]?.pendingWakeupsCount).toBe(0);
    expect(harness.state.sessions[0]?.nextWakeupAt).toBeNull();

    // Next applySyncDelta MUST start from 12 (advanced only after previous HTTP delta merged)
    apiMocks.fetchSyncDelta.mockClear();
    harness.state.noteSyncSeq(15);
    const secondOutcome = await harness.state.applySyncDelta(undefined, {
      onAppliedSummary: (summary) => {
        appliedSummary = summary;
      },
    });
    expect(secondOutcome).toBe("applied");
    expect(apiMocks.fetchSyncDelta).toHaveBeenCalledWith("http://hub-a.test", 12, { limit: 200 });
    expect(appliedSummary).toEqual({ sessionUpsertCount: 0, sessionDeleteCount: 0 });

    // refreshAll() with a stale lower latestSyncSeq MUST NEVER regress appliedSyncSeq backward
    apiMocks.fetchHubBootstrap.mockResolvedValueOnce({
      ...makeBootstrap("A", 8),
      sessions: [clearedSession],
    });
    await harness.state.refreshAll();
    await harness.flush();
    apiMocks.fetchSyncDelta.mockClear();
    await harness.state.applySyncDelta();
    expect(apiMocks.fetchSyncDelta).toHaveBeenCalledWith("http://hub-a.test", 12, { limit: 200 });
  });

  it("clears activeSessionWakeup immediately when pendingWakeupsCount === 0 and derivedState !== waiting_wakeup", () => {
    const staleJob: CronJobRecord = {
      id: "cj_stale",
      name: "Stale wakeup",
      scheduleMode: "once",
      cronExpr: "",
      kind: "turn",
      sessionId: "s1",
      enabled: true,
      runAt: Date.now() + 60_000,
      firedAt: null,
      createdAt: Date.now() - 10_000,
    };
    expect(
      resolveActiveSessionWakeup({
        sessionWakeups: [staleJob],
        pendingWakeupsCount: 0,
        nextWakeupAt: staleJob.runAt,
        derivedState: "idle",
      }),
    ).toBeNull();

    expect(
      resolveActiveSessionWakeup({
        sessionWakeups: [staleJob],
        pendingWakeupsCount: 1,
        nextWakeupAt: staleJob.runAt,
        derivedState: "waiting_wakeup",
      }),
    ).toEqual({
      id: "cj_stale",
      name: "Stale wakeup",
      runAt: staleJob.runAt,
      count: 1,
    });
  });

  it("syncs activeProfile from bootstrap profileName on cold switch to bookmark without profile, backfills bookmark.profile, and preserves exact pill on warm switches", async () => {
    const bootA = makeBootstrap("A", undefined, { profileName: "work" });
    const bootB = makeBootstrap("B", undefined, { profileName: "home" });
    let deferWarmHubB = false;
    const warmHubBDeferred = createDeferred<HubBootstrapResponse>();

    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") return bootA;
      if (base === "http://hub-b.test") {
        if (deferWarmHubB) return await warmHubBDeferred.promise;
        return bootB;
      }
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.activeProfile).toBe("work");

    // 1. Cold switch to a manually added bookmark WITHOUT bookmark.profile
    const bookmarkWithoutProfile = {
      id: "bm_home",
      name: "Home Relay",
      hubUrl: "http://hub-b.test",
    };
    await harness.state.handleConnectSavedHub(bookmarkWithoutProfile);
    await harness.flush();

    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.activeProfile).toBe("home");
    expect(apiMocks.saveSavedHub).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "bm_home",
        name: "Home Relay",
        hubUrl: "http://hub-b.test",
        profile: "home",
      }),
    );

    // 2. Warm switch home -> work (Hub A)
    await harness.state.handleConnectSavedHub({
      id: "bm_work",
      name: "Work Hub",
      hubUrl: "http://hub-a.test",
    });
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.activeProfile).toBe("work");

    // 3. Warm switch work -> home (Hub B) with deferred revalidation:
    //    MUST immediately show "home" from Hub B's unpoisoned cache even BEFORE revalidation finishes!
    deferWarmHubB = true;
    const warmSwitchPromise = harness.state.handleConnectSavedHub(bookmarkWithoutProfile);
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.activeProfile).toBe("home");

    warmHubBDeferred.resolve(bootB);
    await warmSwitchPromise;
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.activeProfile).toBe("home");
  });

  it("updates activeProfile from bootRes.profileName on manual URL switch (handleUpdateHubUrl), ConnectHubScreen auth (handleSubmitAuth), and retry (handleRetryConnection)", async () => {
    const bootA = makeBootstrap("A", undefined, { profileName: "work" });
    const bootB = makeBootstrap("B", undefined, { profileName: "home" });
    const bootC = makeBootstrap("C", undefined, { profileName: "lab" });

    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") return bootA;
      if (base === "http://hub-b.test") return bootB;
      if (base === "http://hub-c.test") return bootC;
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.activeProfile).toBe("work");

    // 1. SettingsView manual URL switch (handleUpdateHubUrl)
    const ok = await harness.state.handleUpdateHubUrl("http://hub-b.test");
    await harness.flush();
    expect(ok).toBe(true);
    expect(harness.state.hubUrl).toBe("http://hub-b.test");
    expect(harness.state.activeProfile).toBe("home");
    expect(apiMocks.saveSavedHub).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hubUrl: "http://hub-b.test",
        profile: "home",
      }),
    );

    // 2. ConnectHubScreen manual URL + Token submit (handleSubmitAuth)
    await harness.state.handleSubmitAuth("http://hub-c.test", "tok-c", {
      rememberCredential: false,
      label: "Lab Hub",
    });
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-c.test");
    expect(harness.state.activeProfile).toBe("lab");
    expect(apiMocks.saveSavedHub).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "Lab Hub",
        hubUrl: "http://hub-c.test",
        profile: "lab",
      }),
    );

    // 3. ConnectHubScreen retry connection (handleRetryConnection)
    await harness.state.handleRetryConnection("http://hub-a.test", { label: "Work Hub" });
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.activeProfile).toBe("work");
    expect(apiMocks.saveSavedHub).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "Work Hub",
        hubUrl: "http://hub-a.test",
        profile: "work",
      }),
    );
  });

  it("restores previous Hub activeProfile on warm-switch 401 rollback and never poisons a legacy Hub cache with the previous Hub profile", async () => {
    const bootA = makeBootstrap("A", undefined, { profileName: "work" });
    const bootB = makeBootstrap("B", undefined, { profileName: "home" });
    const bootLegacyC = makeBootstrap("C"); // no profileName
    let hubBShould401 = false;

    apiMocks.fetchHubBootstrap.mockImplementation(async (base: string) => {
      if (base === "http://hub-a.test") return bootA;
      if (base === "http://hub-b.test") {
        if (hubBShould401) throw new apiMocks.MockHubApiError(401, "Token expired");
        return bootB;
      }
      if (base === "http://hub-c.test") return bootLegacyC;
      throw new Error(`Unexpected bootstrap URL: ${base}`);
    });
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.activeProfile).toBe("work");

    // Populate Hub B in cache, then switch back to Hub A ("work")
    expect(await harness.state.handleUpdateHubUrl("http://hub-b.test")).toBe(true);
    await harness.flush();
    expect(harness.state.activeProfile).toBe("home");

    expect(await harness.state.handleUpdateHubUrl("http://hub-a.test")).toBe(true);
    await harness.flush();
    expect(harness.state.activeProfile).toBe("work");

    // Warm-switch to Hub B fails with 401 -> rollback must restore Hub A's "work" profile pill
    hubBShould401 = true;
    expect(await harness.state.handleUpdateHubUrl("http://hub-b.test")).toBe(false);
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.hubUrl).toBe("http://hub-a.test");
    expect(harness.state.activeProfile).toBe("work");

    // Cold switch to legacy Hub C (no profileName) must NOT backfill "work" onto Hub C's bookmark or cache
    apiMocks.saveSavedHub.mockClear();
    expect(await harness.state.handleUpdateHubUrl("http://hub-c.test")).toBe(true);
    await harness.flush();
    expect(harness.state.hubUrl).toBe("http://hub-c.test");
    const savedCall = apiMocks.saveSavedHub.mock.calls.at(-1)?.[0] as
      | { hubUrl?: string; profile?: string }
      | undefined;
    expect(savedCall?.hubUrl).toBe("http://hub-c.test");
    expect(savedCall?.profile).toBeUndefined();
  });

  it("updates activeProfile from bootstrap profileName on cold browser boot", async () => {
    apiMocks.fetchHubBootstrap.mockResolvedValue(
      makeBootstrap("A", undefined, { profileName: "home" }),
    );
    stubDefaultSecondaryResponses();

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.connState).toBe("connected");
    expect(harness.state.activeProfile).toBe("home");
  });

  it("filters sidechat sessions (edgeKind='sidechat' or id starting with 'side_') across bootstrap, sync/delta, and refreshSessions", async () => {
    const mainSess = makeSession("sess_main_1", "Main Session");
    const sideByEdge: SessionSummary = {
      ...makeSession("custom_sc_1", "SideChat By Edge"),
      edgeKind: "sidechat",
      parentSessionId: mainSess.id,
    };
    const sideById: SessionSummary = {
      ...makeSession("side_abc123", "SideChat By Id"),
      parentSessionId: mainSess.id,
    };

    expect(isSidechatSession(mainSess)).toBe(false);
    expect(isSidechatSession(sideByEdge)).toBe(true);
    expect(isSidechatSession(sideById)).toBe(true);
    expect(filterMainSessions([mainSess, sideByEdge, sideById]).map((s) => s.id)).toEqual([
      "sess_main_1",
    ]);

    // 1. Bootstrap containing leaked sidechats must strip them before committing sessions state
    apiMocks.fetchHubBootstrap.mockResolvedValue({
      ...makeBootstrap("A", 20),
      sessions: [mainSess, sideByEdge, sideById],
    });
    apiMocks.hubFetch.mockImplementation(async (base: string, path: string) => {
      if (path === "/api/v1/sessions") {
        return {
          sessions: [
            { ...mainSess, activeSidechatsCount: 2 },
            sideByEdge,
            sideById,
          ],
        };
      }
      const sec = makeSecondary(base.includes("hub-b") ? "B" : "A");
      if (path === "/api/v1/observatory?range=7d") return sec.overview;
      if (path === "/api/v1/drafts") return { drafts: sec.drafts };
      if (path === "/api/v1/cron") return { jobs: sec.jobs };
      throw new Error(`Unexpected hubFetch ${base}${path}`);
    });

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_main_1"]);

    // 2. Sync delta containing leaked sidechat upserts + updated parent activeSidechatsCount
    apiMocks.fetchSyncDelta.mockResolvedValueOnce({
      reset: false,
      latestSyncSeq: 21,
      hasMore: false,
      upserts: {
        bots: [],
        nodes: [],
        sessions: [
          { ...mainSess, activeSidechatsCount: 1 },
          { ...makeSession("side_new_2", "Leaked Delta SideChat"), edgeKind: "sidechat" },
          makeSession("side_prefix_only", "Leaked Prefix SideChat"),
        ],
        workstreams: [],
      },
      deletes: [],
      inbox: null,
    });
    let summary: { sessionUpsertCount: number; sessionDeleteCount: number } | null = null;
    const outcome = await harness.state.applySyncDelta(undefined, {
      onAppliedSummary: (s) => {
        summary = s;
      },
    });
    await harness.flush();
    expect(outcome).toBe("applied");
    expect(summary).toEqual({ sessionUpsertCount: 1, sessionDeleteCount: 0 });
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_main_1"]);
    expect(harness.state.sessions[0]?.activeSidechatsCount).toBe(1);

    // 3. refreshSessions must also filter sidechats while preserving parent's activeSidechatsCount
    await harness.state.refreshSessions();
    await harness.flush();
    expect(harness.state.sessions.map((s) => s.id)).toEqual(["sess_main_1"]);
    expect(harness.state.sessions[0]?.activeSidechatsCount).toBe(2);
  });

  it("tracks x-nous-proxy-transport headers from bootstrap responses to expose LAN vs Relay transport state", async () => {
    apiMocks.fetchHubBootstrap.mockImplementationOnce(
      async (_base: string, init?: { onResponseHeaders?: (h: Headers) => void }) => {
        init?.onResponseHeaders?.(new Headers({ "x-nous-proxy-transport": "direct" }));
        return makeBootstrap("A", 1);
      },
    );
    apiMocks.hubFetch.mockImplementation(async (_base: string, path: string) => {
      const sec = makeSecondary("A");
      if (path === "/api/v1/observatory?range=7d") return sec.overview;
      if (path === "/api/v1/drafts") return { drafts: sec.drafts };
      if (path === "/api/v1/cron") return { jobs: sec.jobs };
      throw new Error(`Unexpected hubFetch ${path}`);
    });

    const harness = mountUseHubConnection();
    await harness.flush();
    expect(harness.state.hubTransport).toBe("lan");

    apiMocks.fetchHubBootstrap.mockImplementationOnce(
      async (_base: string, init?: { onResponseHeaders?: (h: Headers) => void }) => {
        init?.onResponseHeaders?.(new Headers({ "x-nous-proxy-transport": "relay" }));
        return makeBootstrap("A", 2);
      },
    );
    await harness.state.refreshAll();
    await harness.flush();
    expect(harness.state.hubTransport).toBe("relay");
    expect(harness.state.canReprobeLan).toBe(true);
  });
});
