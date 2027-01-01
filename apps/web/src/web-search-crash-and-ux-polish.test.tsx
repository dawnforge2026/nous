import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotSummary, DurableEventRecord, NodeSummary, SessionSummary } from "./lib/api.js";
import {
  buildSessionFtsItemValue,
  buildWorkstreamFtsItemValue,
  commandPaletteFilter,
  FTS_ITEM_VALUE_PREFIX,
} from "./components/CommandPalette.js";
import { ErrorBoundary, sanitizeErrorMessage } from "./components/ErrorBoundary.js";
import { ConversationStreamList } from "./components/conversation/ConversationStreamList.js";
import { shouldAutoFocusComposer } from "./components/conversation/useConversationActions.js";
import {
  PROGRAMMATIC_SCROLL_GUARD_MS,
  resolveScrollLockStateOnScroll,
  resolveScrollStateOnUserSubmit,
} from "./components/conversation/useConversationStream.js";
import {
  CockpitSidebar,
  resolveBotGroupExpanded,
  sliceChainsRevealingActive,
} from "./components/layout/CockpitSidebar.js";
import { resolveInspectorTabOnSmartToggle } from "./hooks/useCockpitSessions.js";
import {
  captureScrollAnchorFromContainer,
  clearSessionEventsCache,
  clearSessionScrollMemory,
  computeRestoredScrollTop,
  getCachedSessionEvents,
  getSavedSessionScrollPosition,
  getSessionEventsCacheSize,
  getSessionScrollMemorySize,
  MAX_SESSION_EVENTS_CACHE_ENTRIES,
  MAX_SESSION_SCROLL_MEMORY_ENTRIES,
  resolveScrollBottomPillState,
  saveSessionScrollPosition,
  setCachedSessionEvents,
} from "./lib/conversation-session-cache.js";
import { foldRolloverChains } from "./lib/rollover-chains.js";
import {
  collectLocalWebPrefs,
  WEB_PREFS_BRIDGE_KEYS,
} from "./lib/tauri-bridge.js";
import {
  clearInspectorPaneStates,
  clearSidebarScrollTopMemory,
  getInspectorPaneState,
  getSavedSidebarScrollTop,
  INSPECTOR_OPEN_STORAGE_KEY,
  INSPECTOR_TAB_STORAGE_KEY,
  patchInspectorPaneState,
  readSavedExpandedBotIds,
  readSavedExpandedProjectIds,
  readSavedExpandedWorkstreamIds,
  readSavedInspectorOpen,
  readSavedInspectorTab,
  readSavedSidebarHidden,
  readSavedWorkstreamsExpanded,
  readSavedWorkstreamSubTab,
  resolveWorkstreamSubTabForSwitch,
  saveExpandedBotIds,
  saveExpandedProjectIds,
  saveExpandedWorkstreamIds,
  saveInspectorOpen,
  saveInspectorTab,
  saveSidebarHidden,
  saveSidebarScrollTop,
  saveWorkstreamsExpanded,
  saveWorkstreamSubTab,
  SIDEBAR_ACTIVE_TAB_STORAGE_KEY,
  SIDEBAR_EXPANDED_BOTS_STORAGE_KEY,
  SIDEBAR_EXPANDED_PROJECTS_STORAGE_KEY,
  SIDEBAR_EXPANDED_WORKSTREAMS_STORAGE_KEY,
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SIDEBAR_WORKSTREAMS_EXPANDED_STORAGE_KEY,
  WORKSTREAM_LAST_SUBTAB_STORAGE_KEY,
} from "./lib/ui-prefs.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = resolve(SRC_ROOT, "..", "dist");

function makeMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    },
  };
}

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = 1_760_000_000_000;
  return {
    id,
    botId: "bot_1",
    nodeId: "node_1",
    title: `Session ${id}`,
    status: "idle",
    provider: "mock-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    turnCount: 3,
    totalInputTokens: 1200,
    totalCachedTokens: 200,
    totalOutputTokens: 400,
    createdAt: now - 60_000,
    updatedAt: now - 1_000,
    ...overrides,
  };
}

function makeBot(id: string, name: string): BotSummary {
  return {
    id,
    name,
    defaultNodeId: "node_1",
    defaultProvider: "mock-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace",
  };
}

function makeNode(id: string): NodeSummary {
  return {
    id,
    name: "Dev Box",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_760_000_000_000,
    capabilities: {
      acpProviders: ["mock-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
  };
}

function resolveChromiumExecutable(defaultExecutable?: string): string | undefined {
  if (defaultExecutable && existsSync(defaultExecutable)) {
    return defaultExecutable;
  }
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
  ].filter((d): d is string => Boolean(d && existsSync(d)));

  for (const dir of cacheDirs) {
    try {
      const entries = readdirSync(dir)
        .filter((name) => name.startsWith("chromium_headless_shell-") || name.startsWith("chromium-"))
        .sort()
        .reverse();
      for (const entry of entries) {
        const candidates = [
          join(dir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          join(dir, entry, "chrome-linux64", "chrome"),
          join(dir, entry, "chrome-linux", "chrome"),
          join(dir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(dir, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          join(dir, entry, "chrome-win", "chrome.exe"),
        ];
        for (const c of candidates) {
          if (existsSync(c)) return c;
        }
      }
    } catch {
      // ignore unreadable cache dirs
    }
  }
  return undefined;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

afterEach(() => {
  clearSessionScrollMemory();
  clearSessionEventsCache();
  clearInspectorPaneStates();
  clearSidebarScrollTopMemory();
});

describe("P0 · CommandPalette cmdk Crash Fix & IME Composition Guard", () => {
  it("builds stable query-independent FTS values and filters FTS items cleanly by query length", () => {
    const wsVal = buildWorkstreamFtsItemValue({
      workstreamId: "ws_5h_test",
      title: "5h Window Rollout",
      matchDocTitle: "Plan",
      matchDocSlug: "plan",
    });
    const sessVal = buildSessionFtsItemValue(
      { sessionId: "sess_5h_hit", turnIndex: 4 },
      "5h Session Analysis",
    );

    expect(wsVal.startsWith(FTS_ITEM_VALUE_PREFIX)).toBe(true);
    expect(sessVal.startsWith(FTS_ITEM_VALUE_PREFIX)).toBe(true);

    // >=2 chars: backend FTS items always pass through even when query matched body snippet only
    expect(commandPaletteFilter(wsVal, "5h")).toBeGreaterThan(0.5);
    expect(commandPaletteFilter(sessVal, "5h")).toBeGreaterThan(0.5);
    expect(commandPaletteFilter(wsVal, "# 5h")).toBeGreaterThan(0.5);

    // <2 chars: FTS items are cleanly filtered out (defense-in-depth alongside synchronous clear)
    expect(commandPaletteFilter(wsVal, "5")).toBe(0);
    expect(commandPaletteFilter(sessVal, "5 ")).toBe(0);
    expect(commandPaletteFilter(sessVal, "a")).toBe(0);
    expect(commandPaletteFilter(sessVal, "")).toBe(0);

    // Standard non-FTS items still match normally
    expect(commandPaletteFilter("action toggle theme 深色", ">深色")).toBeGreaterThan(0.5);
    expect(commandPaletteFilter("bot Planner", "@plan")).toBeGreaterThan(0.5);
  });

  it(
    "survives real cmdk@1.1.1 FTS query shortening ('5h' -> '5' / '5 ' / 'a' / '5hzzzz') and IME cancel in headless Chromium with 0 errors",
    { timeout: 45_000 },
    async (ctx) => {
      if (!existsSync(join(WEB_DIST_DIR, "index.html"))) {
        ctx.skip();
        return;
      }
      const { chromium } = await import("playwright-core");
      const executablePath = resolveChromiumExecutable(chromium.executablePath());
      if (!executablePath) {
        ctx.skip();
        return;
      }

      const searchRequests: string[] = [];
      const mockNow = Date.now();
      const mockBot = makeBot("bot_1", "Alpha Bot");
      const mockNode = makeNode("node_1");
      const mockSess = makeSession("sess_5h_1", { title: "Five Hour Check" });

      const server: Server = createServer((req, res) => {
        const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = urlObj.pathname;

        if (pathname === "/api/v1/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, profile: "oss", version: "0.9.0" }));
          return;
        }
        if (pathname === "/api/v1/auth/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ authenticated: true, authEnabled: false, mode: "open" }));
          return;
        }
        const mockWorkstreams = [
          {
            id: "ws_5h_1",
            title: "5h Budget Watch",
            status: "active",
            phase: "in_progress",
            tags: ["quota"],
            activeSessionCount: 1,
            totalSessionCount: 1,
            createdAt: mockNow - 50_000,
            updatedAt: mockNow - 1_000,
          },
        ];
        const mockInbox = {
          pendingApprovals: [],
          pendingDecisions: [],
          pendingTakeovers: [],
          pendingDrafts: [],
          pendingTerminalAttention: [],
          offlineNodes: [],
          failedJobs: [],
          totalCount: 0,
        };
        if (pathname === "/api/v1/bootstrap") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              profile: "oss",
              nodes: [mockNode],
              bots: [mockBot],
              projects: [],
              sessions: [mockSess],
              workstreams: mockWorkstreams,
              inbox: mockInbox,
              overview: null,
              drafts: [],
              cronJobs: [],
            }),
          );
          return;
        }
        if (pathname === "/api/v1/nodes") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ nodes: [mockNode] }));
          return;
        }
        if (pathname === "/api/v1/bots") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bots: [mockBot] }));
          return;
        }
        if (pathname === "/api/v1/sessions") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessions: [mockSess] }));
          return;
        }
        if (pathname === "/api/v1/projects") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ projects: [] }));
          return;
        }
        if (pathname === "/api/v1/workstreams") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ workstreams: mockWorkstreams }));
          return;
        }
        if (pathname === "/api/v1/inbox") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(mockInbox));
          return;
        }
        if (pathname === "/api/v1/search") {
          const q = urlObj.searchParams.get("q") ?? "";
          searchRequests.push(q);
          const hits =
            q.toLowerCase() === "5h"
              ? [
                  {
                    sessionId: "sess_5h_1",
                    botId: "bot_1",
                    sessionTitle: "Five Hour Check",
                    turnIndex: 2,
                    content: "Quota resets every 5h window",
                    snippet: "Quota resets every <mark>5h</mark> window",
                  },
                ]
              : [];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ hits }));
          return;
        }
        if (pathname === "/api/v1/workstreams/search") {
          const q = urlObj.searchParams.get("q") ?? "";
          const hits =
            q.toLowerCase() === "5h"
              ? [
                  {
                    workstreamId: "ws_5h_1",
                    title: "5h Budget Watch",
                    status: "active",
                    matchSource: "brief",
                    snippet: "Track <mark>5h</mark> rate limit utilization",
                    updatedAt: mockNow - 1_000,
                  },
                ]
              : [];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ hits }));
          return;
        }
        if (pathname.endsWith("/rollover-chain")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              logicalLaneId: "sess_5h_1",
              currentSessionId: "sess_5h_1",
              latestSessionId: "sess_5h_1",
              rolloverCount: 0,
              generations: [],
            }),
          );
          return;
        }
        if (pathname.startsWith("/api/v1/")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              events: [],
              providers: [],
              jobs: [],
              drafts: [],
              sidechats: [],
              nodes: [mockNode],
            }),
          );
          return;
        }

        // Static assets from apps/web/dist
        const safeRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const fullPath = resolve(WEB_DIST_DIR, safeRel);
        if (!fullPath.startsWith(WEB_DIST_DIR) || !existsSync(fullPath)) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        const mime = MIME_BY_EXT[extname(fullPath)] ?? "application/octet-stream";
        res.writeHead(200, { "content-type": mime });
        res.end(readFileSync(fullPath));
      });

      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const browser = await chromium.launch({ executablePath, headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        const pageErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await page.waitForSelector("#cmdk-trigger-btn", { timeout: 15_000 });

        // Open CommandPalette
        await page.click("#cmdk-trigger-btn");
        const input = page.locator("input[cmdk-input]");
        await input.waitFor({ state: "visible", timeout: 5_000 });

        // 1) Type "5h" -> wait for BOTH FTS groups to mount
        await input.fill("5h");
        await page.waitForSelector('[cmdk-group-heading]:has-text("历史消息全文命中")', {
          timeout: 5_000,
        });
        await page.waitForSelector('[cmdk-group-heading]:has-text("需求全文命中")', {
          timeout: 5_000,
        });

        // 2) Shorten "5h" -> "5" (the exact reproducer that crashed cmdk@1.1.1!)
        await input.press("Backspace");
        await page.waitForTimeout(120);
        expect(pageErrors).toEqual([]);
        expect(await input.isVisible()).toBe(true);
        expect(await page.locator("#root").innerHTML()).not.toBe("");

        // 3) Re-mount FTS hits for "5h", then shorten to "5 " (trailing space)
        await input.fill("5h");
        await page.waitForSelector('[cmdk-group-heading]:has-text("历史消息全文命中")', {
          timeout: 5_000,
        });
        await input.fill("5 ");
        await page.waitForTimeout(120);
        expect(pageErrors).toEqual([]);
        expect(await input.isVisible()).toBe(true);

        // 4) Re-mount FTS hits for "5h", then switch to 1-char "a"
        await input.fill("5h");
        await page.waitForSelector('[cmdk-group-heading]:has-text("历史消息全文命中")', {
          timeout: 5_000,
        });
        await input.fill("a");
        await page.waitForTimeout(120);
        expect(pageErrors).toEqual([]);

        // 5) Re-mount FTS hits for "5h", then extend to 0-hit "5hzzzz"
        await input.fill("5h");
        await page.waitForSelector('[cmdk-group-heading]:has-text("历史消息全文命中")', {
          timeout: 5_000,
        });
        await input.fill("5hzzzz");
        await page.waitForTimeout(350);
        expect(pageErrors).toEqual([]);
        expect(await input.isVisible()).toBe(true);

        // 6) Simulated IME compositionstart -> uncommitted text -> compositionend cancel:
        // must NOT fire remote FTS requests while composing and must NOT crash!
        const reqCountBeforeIme = searchRequests.length;
        await input.evaluate((el: HTMLInputElement) => {
          el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
        });
        await input.fill("pinyin");
        await page.waitForTimeout(350);
        expect(searchRequests.length).toBe(reqCountBeforeIme);

        await input.fill("p");
        await input.evaluate((el: HTMLInputElement) => {
          el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "p" }));
        });
        await page.waitForTimeout(260);
        // Cancelled to 1-char "p": still no remote FTS request and zero errors!
        expect(searchRequests.length).toBe(reqCountBeforeIme);
        expect(pageErrors).toEqual([]);
        expect(await input.isVisible()).toBe(true);
      } finally {
        await browser.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
  );
});

describe("P0 · Global & Scoped React ErrorBoundary", () => {
  it("sanitizes secrets and tokens from displayed error messages", () => {
    const raw = new Error(
      "Request failed with Authorization: Bearer secret_token_123456 and sk-liveabcdef123456 api_key=my_secret_key",
    );
    const cleaned = sanitizeErrorMessage(raw);
    expect(cleaned).not.toContain("secret_token_123456");
    expect(cleaned).not.toContain("sk-liveabcdef123456");
    expect(cleaned).not.toContain("my_secret_key");
    expect(cleaned).toContain("[REDACTED]");
  });

  it("derives error state, renders scoped fallback UI, triggers recovery callbacks, and resets on resetKeys change", () => {
    const derived = ErrorBoundary.getDerivedStateFromError(new Error("Boom in cmdk"));
    expect(derived).toEqual({ hasError: true, errorMessage: "Boom in cmdk" });

    // Verify app-scope fallback UI renders recovery + reload buttons
    const onReset = vi.fn();
    const onClose = vi.fn();
    const appBoundary = new ErrorBoundary({
      scope: "app",
      onReset,
      children: createElement("div", null, "Healthy"),
    });
    appBoundary.state = derived;
    const appHtml = renderToStaticMarkup(appBoundary.render() as React.ReactElement);
    expect(appHtml).toContain('data-testid="app-error-boundary-fallback"');
    expect(appHtml).toContain("尝试恢复");
    expect(appHtml).toContain("重新加载页面");
    expect(appHtml).toContain("Boom in cmdk");

    // Verify modal-scope fallback UI renders close + retry buttons
    const modalBoundary = new ErrorBoundary({
      scope: "modal",
      title: "命令面板渲染异常",
      resetKeys: [true],
      onReset,
      onClose,
      children: createElement("div", null, "Modal"),
    });
    modalBoundary.state = derived;
    const modalHtml = renderToStaticMarkup(modalBoundary.render() as React.ReactElement);
    expect(modalHtml).toContain('data-testid="modal-error-boundary-fallback"');
    expect(modalHtml).toContain("命令面板渲染异常");
    expect(modalHtml).toContain("关闭");
    expect(modalHtml).toContain("重试");

    // Verify handleRetry & handleClose clear error state and invoke callbacks
    const setStateSpy = vi.fn((next: { hasError: boolean; errorMessage: string }) => {
      modalBoundary.state = next;
    });
    modalBoundary.setState = setStateSpy as unknown as typeof modalBoundary.setState;
    modalBoundary.handleRetry();
    expect(modalBoundary.state.hasError).toBe(false);
    expect(onReset).toHaveBeenCalledTimes(1);

    modalBoundary.state = derived;
    modalBoundary.handleClose();
    expect(modalBoundary.state.hasError).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Verify componentDidUpdate auto-resets when resetKeys change
    modalBoundary.state = derived;
    modalBoundary.componentDidUpdate({
      scope: "modal",
      resetKeys: [false],
      children: createElement("div"),
    });
    expect(modalBoundary.state.hasError).toBe(false);

    // Verify wiring across main.tsx, CockpitModals.tsx, RightInspector.tsx
    const mainSrc = readFileSync(join(SRC_ROOT, "main.tsx"), "utf8");
    const modalsSrc = readFileSync(join(SRC_ROOT, "components", "layout", "CockpitModals.tsx"), "utf8");
    const inspectorSrc = readFileSync(join(SRC_ROOT, "components", "RightInspector.tsx"), "utf8");
    expect(mainSrc).toContain("<ErrorBoundary");
    expect(modalsSrc).toContain("cmdk-error-boundary-fallback");
    expect(modalsSrc).toContain("global-search-error-boundary-fallback");
    expect(inspectorSrc).toContain("inspector-error-boundary-fallback");
  });
});

describe("P1 · Conversation Scroll Stability, Reading Position Memory, SWR Cache & Side Chat Lock", () => {
  it("prevents tall optimistic bubble growth during programmatic bottom-pin from falsely locking userLockedReading", () => {
    expect(PROGRAMMATIC_SCROLL_GUARD_MS).toBeGreaterThanOrEqual(200);
    expect(resolveScrollStateOnUserSubmit()).toEqual({
      userAtBottom: true,
      userLockedReading: false,
      showScrollBottomBtn: false,
      shouldScrollToBottom: true,
    });

    // While programmatic scroll guard is active, a tall bubble expanding distanceFromBottom to 280px
    // MUST stay pinned at bottom and NOT flip userLockedReading to true!
    const duringSubmitGrowth = resolveScrollLockStateOnScroll({
      distanceFromBottom: 280,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 10_100,
      lastUserScrollIntentAtMs: 0,
      isProgrammaticScrollGuardActive: true,
    });
    expect(duringSubmitGrowth).toEqual({
      userAtBottom: true,
      userLockedReading: false,
    });

    // Once programmatic guard is disarmed (e.g. user wheeled up), distanceFromBottom >= 72 immediately locks reading
    const afterUserWheelUp = resolveScrollLockStateOnScroll({
      distanceFromBottom: 280,
      prevUserLockedReading: false,
      prevUserAtBottom: true,
      nowMs: 10_200,
      lastUserScrollIntentAtMs: 10_190,
      isProgrammaticScrollGuardActive: false,
    });
    expect(afterUserWheelUp).toEqual({
      userAtBottom: false,
      userLockedReading: true,
    });
  });

  it("saves and restores per-session reading position with bounded LRU (100) and [data-turn-index] anchoring", () => {
    // Capture anchor from container DOM mock
    const mockTurn3 = {
      getAttribute: (name: string) => (name === "data-turn-index" ? "3" : null),
      getBoundingClientRect: () => ({ top: 140, bottom: 320 }),
    } as unknown as HTMLElement;
    const mockTurn2 = {
      getAttribute: (name: string) => (name === "data-turn-index" ? "2" : null),
      getBoundingClientRect: () => ({ top: -180, bottom: 90 }),
    } as unknown as HTMLElement;

    const container = {
      scrollTop: 500,
      scrollHeight: 2400,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 100 }) as DOMRect,
      querySelectorAll: () => [mockTurn2, mockTurn3] as unknown as NodeListOf<HTMLElement>,
      querySelector: (sel: string) => (sel === '[data-turn-index="3"]' ? mockTurn3 : null),
    };

    const captured = captureScrollAnchorFromContainer(container);
    expect(captured).toEqual({ anchorTurnIndex: 3, anchorOffsetPx: 40 });

    saveSessionScrollPosition("sess_A", {
      wasAtBottom: false,
      scrollTop: 500,
      anchorTurnIndex: captured.anchorTurnIndex,
      anchorOffsetPx: captured.anchorOffsetPx,
      visibleTurnCount: 40,
    });

    const restoredSnap = getSavedSessionScrollPosition("sess_A");
    expect(restoredSnap).toMatchObject({
      wasAtBottom: false,
      scrollTop: 500,
      anchorTurnIndex: 3,
      anchorOffsetPx: 40,
      visibleTurnCount: 40,
    });

    // When new content later shifts turn 3 down by +120px visually, computeRestoredScrollTop compensates accurately
    const shiftedContainer = {
      ...container,
      scrollTop: 0,
      querySelector: (sel: string) =>
        sel === '[data-turn-index="3"]'
          ? ({ getBoundingClientRect: () => ({ top: 760 }) } as unknown as HTMLElement)
          : null,
    };
    expect(computeRestoredScrollTop(shiftedContainer, restoredSnap!)).toBe(620);

    // Fallback to raw scrollTop if anchor element isn't present
    const fallbackContainer = {
      ...container,
      querySelector: () => null,
    };
    expect(computeRestoredScrollTop(fallbackContainer, restoredSnap!)).toBe(500);

    // Verify bounded LRU eviction at MAX_SESSION_SCROLL_MEMORY_ENTRIES (100)
    clearSessionScrollMemory();
    for (let i = 0; i < MAX_SESSION_SCROLL_MEMORY_ENTRIES + 15; i++) {
      saveSessionScrollPosition(`sess_${i}`, {
        wasAtBottom: false,
        scrollTop: i * 10,
        anchorTurnIndex: i,
        anchorOffsetPx: 0,
        visibleTurnCount: 20,
      });
    }
    expect(getSessionScrollMemorySize()).toBe(MAX_SESSION_SCROLL_MEMORY_ENTRIES);
    expect(getSavedSessionScrollPosition("sess_0")).toBeNull();
    expect(getSavedSessionScrollPosition(`sess_${MAX_SESSION_SCROLL_MEMORY_ENTRIES + 14}`)).not.toBeNull();
  });

  it("caches per-session events in a bounded SWR LRU store (20) isolated by hubUrl", () => {
    const sampleEvt: DurableEventRecord = {
      seq: 1,
      eventId: "ev_1",
      sessionId: "sess_swr",
      turnIndex: 1,
      generation: 1,
      kind: "user_msg",
      payload: { text: "Hello" },
      createdAt: 1_760_000_000_000,
    };
    setCachedSessionEvents("http://127.0.0.1:8787", "sess_swr", {
      events: [sampleEvt],
      subagentSummaries: [],
      hasMore: false,
      activeTurnStartedAt: null,
    });
    expect(getCachedSessionEvents("http://127.0.0.1:8787", "sess_swr")?.events).toHaveLength(1);
    expect(getCachedSessionEvents("http://127.0.0.1:9999", "sess_swr")).toBeNull();

    clearSessionEventsCache();
    for (let i = 0; i < MAX_SESSION_EVENTS_CACHE_ENTRIES + 5; i++) {
      setCachedSessionEvents("http://127.0.0.1:8787", `sess_c_${i}`, {
        events: [sampleEvt],
        subagentSummaries: [],
        hasMore: false,
        activeTurnStartedAt: null,
      });
    }
    expect(getSessionEventsCacheSize()).toBe(MAX_SESSION_EVENTS_CACHE_ENTRIES);
    expect(getCachedSessionEvents("http://127.0.0.1:8787", "sess_c_0")).toBeNull();
    expect(getCachedSessionEvents("http://127.0.0.1:8787", "sess_c_24")).not.toBeNull();
  });

  it("renders dynamic floating scroll-to-bottom pill for streaming / new reply / idle states and wires Side Chat scroll lock", () => {
    expect(resolveScrollBottomPillState({ isStreaming: true, hasUnseenNewContent: false })).toEqual({
      mode: "streaming",
      label: "正在生成 · 回到底部",
      showPulseDot: true,
    });
    expect(resolveScrollBottomPillState({ isStreaming: false, hasUnseenNewContent: true })).toEqual({
      mode: "new_reply",
      label: "有新回复 · 回到底部",
      showPulseDot: true,
    });
    expect(resolveScrollBottomPillState({ isStreaming: false, hasUnseenNewContent: false })).toEqual({
      mode: "idle",
      label: "回到底部",
      showPulseDot: false,
    });

    const sess = makeSession("sess_pill");
    const html = renderToStaticMarkup(
      createElement(ConversationStreamList, {
        scrollContainerRef: { current: null },
        onContainerScroll: () => undefined,
        showScrollBottomBtn: true,
        isStreaming: true,
        hasUnseenNewContent: false,
        onScrollToBottom: () => undefined,
        theme: "light",
        session: sess,
        bot: makeBot("bot_1", "Alpha"),
        node: makeNode("node_1"),
        project: null,
        effectiveCwd: "/workspace",
        pasteShortcutLabel: "Ctrl+V",
        activeStreamSessionId: sess.id,
        isViewingOlderSegment: false,
        unloadedPriorGenerationsCount: 0,
        loadingPriorGen: false,
        unloadedPriorAnchorLabel: "",
        onLoadPriorGeneration: async () => undefined,
        priorSegmentTimelines: [],
        priorChainGenerations: [],
        currentChainGen: null,
        resolveRolloverDividerMeta: () => ({
          fromSessionId: "",
          toSessionId: "",
          toGenerationIndex: 1,
          isJustNow: false,
          rolloverReason: null,
          continuityBrief: null,
        }),
        hasMoreEvents: false,
        loadingEvents: false,
        loadingEarlierEvents: false,
        onLoadEarlierEvents: async () => undefined,
        eventsLength: 0,
        loadedPriorSegmentsLength: 0,
        turns: [],
        eventsByTurn: new Map(),
        optimisticMsg: null,
        hasLiveStream: true,
        liveAttachesToLastTurn: false,
        liveText: "Streaming response...",
        liveThinking: "",
        runningElapsedMs: 1200,
        onOpenFile: () => undefined,
        sharedTurnProps: {} as never,
      }),
    );
    expect(html).toContain('data-testid="scroll-to-bottom-btn"');
    expect(html).toContain('data-pill-mode="streaming"');
    expect(html).toContain('data-testid="scroll-to-bottom-pulse-dot"');
    expect(html).toContain("正在生成 · 回到底部");

    // Verify Side Chat uses scroll lock + programmatic guard + floating button (no unconditional scroll-hijack)
    const sidechatSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorSidechatPane.tsx"),
      "utf8",
    );
    expect(sidechatSrc).toContain("sidechatLockedReadingRef");
    expect(sidechatSrc).toContain("sidechatProgrammaticGuardUntilRef");
    expect(sidechatSrc).toContain('data-testid="sidechat-scroll-bottom-btn"');
    expect(sidechatSrc).toContain("pinSidechatToBottom");
  });
});

describe("P1 · Sidebar Persistence, Bots Smart Default Expansion, Active Reveal & Tauri Bridge Allowlist", () => {
  it("persists sidebar collapse maps, workstreamsExpanded, sidebarHidden, and scrollTop across toggles/reloads", () => {
    const mock = makeMockStorage();

    saveSidebarHidden(true, mock.storage);
    expect(readSavedSidebarHidden(mock.storage)).toBe(true);

    saveWorkstreamsExpanded(false, mock.storage);
    expect(readSavedWorkstreamsExpanded(mock.storage)).toBe(false);

    saveExpandedBotIds({ bot_1: true, bot_2: false }, mock.storage);
    expect(readSavedExpandedBotIds(mock.storage)).toEqual({ bot_1: true, bot_2: false });

    saveExpandedWorkstreamIds({ ws_1: true }, mock.storage);
    expect(readSavedExpandedWorkstreamIds(mock.storage)).toEqual({ ws_1: true });

    saveExpandedProjectIds({ proj_1: true }, mock.storage);
    expect(readSavedExpandedProjectIds(mock.storage)).toEqual({ proj_1: true });

    saveSidebarScrollTop("bots", 340);
    expect(getSavedSidebarScrollTop("bots")).toBe(340);
  });

  it("expands active/running/needs-you bots by default regardless of effectiveHighlightedSection and supports expand-all toggle", () => {
    // Active session's bot expands even without effectiveHighlightedSection === "bot"
    expect(
      resolveBotGroupExpanded({
        botId: "bot_1",
        savedExpanded: undefined,
        route: { kind: "session", sessionId: "sess_1" },
        activeSession: { botId: "bot_1" },
        runningCount: 0,
        waitingCount: 0,
      }),
    ).toBe(true);

    // Route kind === "bot" expands that bot
    expect(
      resolveBotGroupExpanded({
        botId: "bot_2",
        savedExpanded: undefined,
        route: { kind: "bot", botId: "bot_2" },
        activeSession: null,
        runningCount: 0,
        waitingCount: 0,
      }),
    ).toBe(true);

    // Running or needs-you bot expands automatically
    expect(
      resolveBotGroupExpanded({
        botId: "bot_3",
        savedExpanded: undefined,
        route: { kind: "inbox" },
        activeSession: null,
        runningCount: 1,
        waitingCount: 0,
      }),
    ).toBe(true);
    expect(
      resolveBotGroupExpanded({
        botId: "bot_4",
        savedExpanded: undefined,
        route: { kind: "inbox" },
        activeSession: null,
        runningCount: 0,
        waitingCount: 1,
      }),
    ).toBe(true);

    // Explicit saved collapse (`false`) ALWAYS overrides smart default
    expect(
      resolveBotGroupExpanded({
        botId: "bot_1",
        savedExpanded: false,
        route: { kind: "session", sessionId: "sess_1" },
        activeSession: { botId: "bot_1" },
        runningCount: 2,
        waitingCount: 1,
      }),
    ).toBe(false);

    // Active session sitting past default cap is auto-revealed
    const manySessions = Array.from({ length: 16 }, (_, idx) =>
      makeSession(`sess_${idx}`, { updatedAt: 1_760_000_000_000 - idx * 1000 }),
    );
    const chains = foldRolloverChains(manySessions);
    const revealed = sliceChainsRevealingActive(chains, 12, false, "sess_14");
    expect(revealed).toHaveLength(15);
    expect(revealed.some((c) => c.latest.id === "sess_14")).toBe(true);

    // SSR of CockpitSidebar on "bots" tab with effectiveHighlightedSection="temp" still expands active bot & renders toggle-all btn
    const botA = makeBot("bot_1", "Alpha");
    const botB = makeBot("bot_2", "Beta");
    const sessA = makeSession("sess_a", { botId: "bot_1" });
    const sessB = makeSession("sess_b", { botId: "bot_2" });
    const botChains = foldRolloverChains([sessA, sessB]);
    const html = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        hubUrl: "http://127.0.0.1:8787",
        activeProfile: "oss",
        switchingHub: false,
        hubSwitcherOpen: false,
        onHubSwitcherOpenChange: () => undefined,
        localProfiles: [],
        savedHubs: [],
        isMacOverlay: false,
        isMobileViewport: false,
        resolvedTheme: "light",
        route: { kind: "session", sessionId: "sess_a" },
        lastBotSubTab: "chats",
        activeSession: sessA,
        effectiveHighlightedSection: "temp",
        activeWorkstreams: [],
        archivedWorkstreams: [],
        nonArchivedSessions: [sessA, sessB],
        foldedNonArchivedChains: botChains,
        tempSessionChains: botChains,
        bots: [botA, botB],
        projects: [],
        nodes: [makeNode("node_1")],
        nodeById: new Map([["node_1", makeNode("node_1")]]),
        botById: new Map([
          ["bot_1", botA],
          ["bot_2", botB],
        ]),
        inboxBadgeCount: 0,
        pendingTakeoverCount: 0,
        pendingApprovalsByWorkstreamId: new Map<string, number>(),
        pendingApprovalSessionIds: new Set<string>(),
        totalWorkstreamPendingApprovals: 0,
        wsConnected: true,
        onlineNodes: 1,
        renamingSessionId: null,
        renameDraft: "",
        onChangeRenameDraft: () => undefined,
        onStartRename: () => undefined,
        onCancelRename: () => undefined,
        onCommitRename: async () => undefined,
        onTogglePinSession: async () => undefined,
        onArchiveSession: async () => undefined,
        onDeleteSession: async () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
        onHideSidebar: () => undefined,
        onCloseMobileDrawer: () => undefined,
        onOpenCmdk: () => undefined,
        onOpenCreateWorkstream: () => undefined,
        onOpenCreateBot: () => undefined,
        onOpenCreateProject: () => undefined,
        onCreateSessionForBot: async () => undefined,
        onConnectLocalProfile: async () => undefined,
        onConnectSavedHub: async () => undefined,
        onDisconnect: async () => undefined,
        initialTab: "bots",
      }),
    );

    expect(html).toContain('data-testid="sidebar-bots-toggle-all-btn"');
    expect(html).toContain('data-testid="sidebar-bot-group-bot_1" data-expanded="true"');
    expect(html).toContain('data-testid="sidebar-bot-group-bot_2" data-expanded="false"');
    expect(html).toContain('data-session-id="sess_a"');
  });

  it("includes all new non-secret UI preference keys in tauri-bridge WEB_PREFS_BRIDGE_KEYS", () => {
    const requiredKeys = [
      SIDEBAR_ACTIVE_TAB_STORAGE_KEY,
      SIDEBAR_HIDDEN_STORAGE_KEY,
      SIDEBAR_WORKSTREAMS_EXPANDED_STORAGE_KEY,
      SIDEBAR_EXPANDED_WORKSTREAMS_STORAGE_KEY,
      SIDEBAR_EXPANDED_BOTS_STORAGE_KEY,
      SIDEBAR_EXPANDED_PROJECTS_STORAGE_KEY,
      INSPECTOR_OPEN_STORAGE_KEY,
      INSPECTOR_TAB_STORAGE_KEY,
      WORKSTREAM_LAST_SUBTAB_STORAGE_KEY,
    ];
    for (const key of requiredKeys) {
      expect(WEB_PREFS_BRIDGE_KEYS).toContain(key);
    }

    const g = globalThis as unknown as { window?: { localStorage?: Storage } };
    const prevWindow = g.window;
    const mock = makeMockStorage({
      [SIDEBAR_EXPANDED_BOTS_STORAGE_KEY]: JSON.stringify({ bot_1: true }),
      [INSPECTOR_OPEN_STORAGE_KEY]: "1",
      [INSPECTOR_TAB_STORAGE_KEY]: "diff",
      [WORKSTREAM_LAST_SUBTAB_STORAGE_KEY]: "sessions",
      nous_hub_api_token: "must_never_leak",
    });
    g.window = { localStorage: mock.storage as unknown as Storage };
    try {
      const collected = collectLocalWebPrefs();
      expect(collected[SIDEBAR_EXPANDED_BOTS_STORAGE_KEY]).toBe('{"bot_1":true}');
      expect(collected[INSPECTOR_OPEN_STORAGE_KEY]).toBe("1");
      expect(collected[INSPECTOR_TAB_STORAGE_KEY]).toBe("diff");
      expect(collected[WORKSTREAM_LAST_SUBTAB_STORAGE_KEY]).toBe("sessions");
      expect(collected).not.toHaveProperty("nous_hub_api_token");
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});

describe("P1 · Composer Auto-Focus Guards, Inspector Persistence & Workstream Sub-Tab Memory", () => {
  it("guards desktop composer auto-focus against mobile, unfocused split panes, modals, inputs, and text selections", () => {
    const cleanDoc = {
      body: { tagName: "BODY" } as unknown as HTMLElement,
      documentElement: { tagName: "HTML" } as unknown as HTMLElement,
      activeElement: null as Element | null,
      querySelector: () => null,
    };
    const cleanWin = {
      getSelection: () => ({ isCollapsed: true, toString: () => "" }) as unknown as Selection,
    };

    // Allowed on desktop focused pane
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        isViewingOlderSegment: false,
        doc: cleanDoc,
        win: cleanWin,
      }),
    ).toBe(true);

    // Blocked on mobile, unfocused split pane, or older rollover segment
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: true,
        isFocusedPane: true,
        doc: cleanDoc,
        win: cleanWin,
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: false,
        doc: cleanDoc,
        win: cleanWin,
      }),
    ).toBe(false);
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        isViewingOlderSegment: true,
        doc: cleanDoc,
        win: cleanWin,
      }),
    ).toBe(false);

    // Blocked when a modal / command palette is open
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        doc: { ...cleanDoc, querySelector: () => ({}) as Element },
        win: cleanWin,
      }),
    ).toBe(false);

    // Blocked when user is typing in another input (e.g. session rename or find bar)
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        doc: {
          ...cleanDoc,
          activeElement: { tagName: "INPUT", id: "find-input" } as unknown as Element,
        },
        win: cleanWin,
      }),
    ).toBe(false);

    // Allowed when activeElement is already the composer itself
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        doc: {
          ...cleanDoc,
          activeElement: { tagName: "TEXTAREA", id: "turn-prompt-input" } as unknown as Element,
        },
        win: cleanWin,
      }),
    ).toBe(true);

    // Blocked when user has an active text selection
    expect(
      shouldAutoFocusComposer({
        isMobileViewport: false,
        isFocusedPane: true,
        doc: cleanDoc,
        win: {
          getSelection: () =>
            ({ isCollapsed: false, toString: () => "selected text" }) as unknown as Selection,
        },
      }),
    ).toBe(false);
  });

  it("persists RightInspector open/tab prefs and preserves pane state across Cmd+. toggles within the same session", () => {
    const mock = makeMockStorage();
    expect(readSavedInspectorOpen(mock.storage)).toBe(false);
    expect(readSavedInspectorTab(mock.storage)).toBe("info");

    saveInspectorOpen(true, mock.storage);
    saveInspectorTab("files", mock.storage);
    expect(readSavedInspectorOpen(mock.storage)).toBe(true);
    expect(readSavedInspectorTab(mock.storage)).toBe("files");

    // Per-session pane state retention across Cmd+. close/reopen
    patchInspectorPaneState("sess_1", {
      lastPreviewSubTab: "web",
      visitedFiles: true,
      visitedDiff: true,
      openFilePath: "apps/web/src/App.tsx",
      diffMode: "vs_base",
      diffSelectedWorkspaceKey: "node_1::/repo",
    });
    const restored = getInspectorPaneState("sess_1");
    expect(restored).toMatchObject({
      lastPreviewSubTab: "web",
      visitedFiles: true,
      visitedDiff: true,
      openFilePath: "apps/web/src/App.tsx",
      diffMode: "vs_base",
      diffSelectedWorkspaceKey: "node_1::/repo",
    });
    expect(getInspectorPaneState("sess_other")).toBeNull();

    // Smart toggle (Cmd+. / Ctrl+\) preserves user's active/saved tab instead of resetting to info/diff
    expect(
      resolveInspectorTabOnSmartToggle({
        routeKind: "session",
        hasWorktree: false,
        currentTab: "files",
        hasExplicitOrSavedTab: true,
      }),
    ).toBe("files");
    expect(
      resolveInspectorTabOnSmartToggle({
        routeKind: "session",
        hasWorktree: true,
        currentTab: "web",
        hasExplicitOrSavedTab: true,
      }),
    ).toBe("web");
    expect(
      resolveInspectorTabOnSmartToggle({
        routeKind: "session",
        hasWorktree: true,
        currentTab: "info",
        hasExplicitOrSavedTab: false,
      }),
    ).toBe("diff");
    expect(
      resolveInspectorTabOnSmartToggle({
        routeKind: "session",
        hasWorktree: false,
        currentTab: "info",
        hasExplicitOrSavedTab: false,
      }),
    ).toBe("info");
  });

  it("remembers Workstream sub-tab across switches and falls back archive -> brief for active workstreams", () => {
    const mock = makeMockStorage();
    expect(readSavedWorkstreamSubTab(mock.storage)).toBe("brief");

    saveWorkstreamSubTab("sessions", mock.storage);
    expect(readSavedWorkstreamSubTab(mock.storage)).toBe("sessions");
    expect(resolveWorkstreamSubTabForSwitch("sessions", "active")).toBe("sessions");
    expect(resolveWorkstreamSubTabForSwitch("trace", "active")).toBe("trace");
    expect(resolveWorkstreamSubTabForSwitch("worktrees", "archived")).toBe("worktrees");

    // Switching from an archived workstream's "archive" tab to an active workstream falls back to "brief"
    expect(resolveWorkstreamSubTabForSwitch("archive", "active")).toBe("brief");
    // Switching from an archived workstream's "archive" tab to another archived workstream keeps "archive"
    expect(resolveWorkstreamSubTabForSwitch("archive", "archived")).toBe("archive");
    // Invalid / unknown tab falls back safely to "brief"
    expect(resolveWorkstreamSubTabForSwitch("unknown_tab", "active")).toBe("brief");
  });
});
