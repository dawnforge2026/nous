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
    saveSavedHub: vi.fn((bookmark: { name: string; hubUrl: string }) => [bookmark]),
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

import { useHubConnection } from "./hooks/useHubConnection.js";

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

function makeBootstrap(hubLabel: string): HubBootstrapResponse {
  return {
    authenticated: true,
    nodes: [{ id: `node_${hubLabel}`, name: `Node ${hubLabel}` } as unknown as NodeSummary],
    bots: [{ id: `bot_${hubLabel}`, name: `Bot ${hubLabel}` } as unknown as BotSummary],
    sessions: [makeSession(`sess_${hubLabel}`, `Session ${hubLabel}`)],
    projects: [{ id: `proj_${hubLabel}`, name: `Project ${hubLabel}` } as unknown as ProjectSummary],
    workstreams: [{ id: `ws_${hubLabel}`, title: `WS ${hubLabel}` } as unknown as WorkstreamSummary],
    inbox: makeInbox(1, hubLabel),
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
});
