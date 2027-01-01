import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchHubBootstrap,
  type BotSummary,
  type InboxPayload,
  type ProjectSummary,
  type SessionSummary,
  type WorkstreamSummary,
} from "./api.js";
import {
  HubSnapshotCache,
  SwitchSequenceGuard,
  normalizeHubCacheKey,
  resolveSafeHubRoute,
  type SwitchableRoute,
} from "./hub-switch-cache.js";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    botId: "bot-1",
    nodeId: "node-1",
    title: "Session",
    status: "idle",
    archived: false,
    updatedAt: 1000,
    ...overrides,
  } as SessionSummary;
}

function makeBot(id: string): BotSummary {
  return {
    id,
    name: `Bot ${id}`,
    defaultNodeId: "node-1",
    defaultProvider: "claude-acp",
    defaultModel: "claude-sonnet",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/tmp",
  };
}

function makeEmptyInbox(overrides?: Partial<InboxPayload>): InboxPayload {
  return {
    generatedAt: Date.now(),
    pendingApprovals: [],
    pendingDrafts: [],
    pendingTakeovers: [],
    offlineNodes: [],
    failedJobs: [],
    totalCount: 0,
    ...overrides,
  };
}

describe("v0.7.4 HubSnapshotCache, safe route resolution & out-of-order switch cancellation", () => {
  it("normalizes Hub URLs, persists per-Hub snapshots + lastRoute, and enforces bounded LRU eviction", () => {
    const cache = new HubSnapshotCache<SwitchableRoute>(2);
    expect(normalizeHubCacheKey(" http://127.0.0.1:8787/// ")).toBe("http://127.0.0.1:8787");

    const baseEntry = {
      nodes: [],
      bots: [makeBot("bot-a")],
      sessions: [makeSession({ id: "sess-a" })],
      projects: [] as ProjectSummary[],
      workstreams: [] as WorkstreamSummary[],
      inbox: makeEmptyInbox(),
      overview: null,
      drafts: [],
      cronJobs: [],
      lastRoute: { kind: "session", sessionId: "sess-a" } as SwitchableRoute,
      cachedToken: "tok-a",
      updatedAt: 100,
    };

    cache.set("http://hub-a.local:8787/", baseEntry);
    cache.set("http://hub-b.local:8787", {
      ...baseEntry,
      lastRoute: { kind: "inbox" },
      cachedToken: "tok-b",
    });
    expect(cache.size).toBe(2);

    // Touch hub-a so hub-b becomes LRU oldest
    const hitA = cache.get("http://hub-a.local:8787");
    expect(hitA?.lastRoute).toEqual({ kind: "session", sessionId: "sess-a" });
    cache.saveRoute("http://hub-a.local:8787", { kind: "nodes" });
    expect(cache.get("http://hub-a.local:8787")?.lastRoute).toEqual({ kind: "nodes" });

    // Adding hub-c evicts hub-b while preserving hub-a
    cache.set("http://hub-c.local:8787", { ...baseEntry, cachedToken: "tok-c" });
    expect(cache.size).toBe(2);
    expect(cache.get("http://hub-b.local:8787")).toBeNull();
    expect(cache.get("http://hub-a.local:8787")?.cachedToken).toBe("tok-a");
    expect(cache.get("http://hub-c.local:8787")?.cachedToken).toBe("tok-c");
  });

  it("restores valid per-Hub lastRoute and never keeps a stale sessionId from another Hub", () => {
    const hubBData = {
      sessions: [
        makeSession({ id: "sess-b-archived", archived: true, updatedAt: 5000 }),
        makeSession({ id: "sess-b-older", updatedAt: 2000 }),
        makeSession({ id: "sess-b-latest", updatedAt: 4000 }),
      ],
      bots: [makeBot("bot-b")],
      projects: [{ id: "proj-b" } as ProjectSummary],
      workstreams: [{ id: "ws-b" } as WorkstreamSummary],
      inbox: makeEmptyInbox(),
    };

    // 1. Valid saved route on Hub B is restored verbatim
    expect(resolveSafeHubRoute({ kind: "session", sessionId: "sess-b-older" }, hubBData)).toEqual({
      kind: "session",
      sessionId: "sess-b-older",
    });

    // 2. Stale sessionId from Hub A falls back cleanly to latest active non-archived session on Hub B
    expect(resolveSafeHubRoute({ kind: "session", sessionId: "sess-from-hub-a" }, hubBData)).toEqual({
      kind: "session",
      sessionId: "sess-b-latest",
    });

    // 3. When Hub B has pending approvals/drafts/takeovers and saved route is missing/invalid -> routes to inbox
    const withPending = {
      ...hubBData,
      inbox: makeEmptyInbox({
        pendingApprovals: [{ id: "apr-1" } as unknown as InboxPayload["pendingApprovals"][number]],
        totalCount: 1,
      }),
    };
    expect(resolveSafeHubRoute({ kind: "bot", botId: "non-existent-bot" }, withPending)).toEqual({
      kind: "inbox",
    });

    const withPendingDecision = {
      ...hubBData,
      inbox: makeEmptyInbox({
        pendingDecisions: [
          {
            id: "dec_1",
            sessionId: "sess-b-latest",
            botId: "bot-b",
            title: "Choose DB",
            question: "SQLite or Postgres?",
            options: [
              { id: "sqlite", label: "SQLite" },
              { id: "pg", label: "Postgres" },
            ],
            multiSelect: false,
            allowCustomText: true,
            status: "pending",
            requestedGeneration: 1,
            createdAt: Date.now(),
          },
        ],
        totalCount: 1,
      }),
    };
    expect(resolveSafeHubRoute(null, withPendingDecision)).toEqual({
      kind: "inbox",
    });

    // 4. When Hub has no active sessions -> falls back to first bot, then inbox if no bots
    expect(
      resolveSafeHubRoute(null, {
        ...hubBData,
        sessions: [makeSession({ id: "archived-only", archived: true })],
      }),
    ).toEqual({ kind: "bot", botId: "bot-b", subTab: "chats" });

    expect(
      resolveSafeHubRoute(null, {
        ...hubBData,
        sessions: [],
        bots: [],
      }),
    ).toEqual({ kind: "inbox" });
  });

  it("cancels superseded switches via AbortSignal and rejects out-of-order stale responses", () => {
    const guard = new SwitchSequenceGuard();
    const s1 = guard.begin();
    expect(guard.isCurrent(s1.seq)).toBe(true);
    expect(s1.signal.aborted).toBe(false);

    // Rapid second switch immediately aborts s1 and invalidates s1.seq
    const s2 = guard.begin();
    expect(s1.signal.aborted).toBe(true);
    expect(guard.isCurrent(s1.seq)).toBe(false);
    expect(guard.isCurrent(s2.seq)).toBe(true);
    expect(s2.signal.aborted).toBe(false);

    // Explicit cancel (e.g., disconnect) aborts s2 as well
    guard.cancel();
    expect(s2.signal.aborted).toBe(true);
    expect(guard.isCurrent(s2.seq)).toBe(false);
  });
});

describe("fetchHubBootstrap legacy 404 fallback profileName resolution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("best-effort populates profileName from /api/v1/health when /api/v1/bootstrap returns 404", async () => {
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/bootstrap")) {
        return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/api/v1/nodes")) {
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/bots")) {
        return new Response(JSON.stringify({ bots: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/sessions")) {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/workstreams?status=all")) {
        return new Response(JSON.stringify({ workstreams: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/inbox")) {
        return new Response(JSON.stringify(makeEmptyInbox()), { status: 200 });
      }
      if (url.endsWith("/api/v1/health")) {
        return new Response(JSON.stringify({ ok: true, profile: "home" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", mockFetch);

    const payload = await fetchHubBootstrap("http://legacy-hub.test");
    expect(payload.authenticated).toBe(true);
    expect(payload.profileName).toBe("home");
  });

  it("stays resilient and omits profileName when /api/v1/health fails during 404 fallback", async () => {
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/bootstrap")) {
        return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/api/v1/nodes")) {
        return new Response(JSON.stringify({ nodes: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/bots")) {
        return new Response(JSON.stringify({ bots: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/sessions")) {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/projects")) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/workstreams?status=all")) {
        return new Response(JSON.stringify({ workstreams: [] }), { status: 200 });
      }
      if (url.endsWith("/api/v1/inbox")) {
        return new Response(JSON.stringify(makeEmptyInbox()), { status: 200 });
      }
      if (url.endsWith("/api/v1/health")) {
        return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", mockFetch);

    const payload = await fetchHubBootstrap("http://legacy-hub.test");
    expect(payload.authenticated).toBe(true);
    expect(payload.profileName).toBeUndefined();
  });
});
