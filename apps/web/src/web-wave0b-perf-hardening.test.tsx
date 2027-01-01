import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  MARKDOWN_HIGHLIGHT_LANGUAGES,
  MarkdownRenderer,
} from "./components/MarkdownRenderer.js";
import { SCROLL_SNAPSHOT_PERSIST_DEBOUNCE_MS } from "./components/conversation/useConversationStream.js";
import {
  clearSessionComposerDraft,
  hasAnyComposerDraft,
  resetComposerDraftStoreForTests,
  setSessionComposerDraft,
} from "./lib/composer-drafts.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SRC_ROOT, "..");
const WEB_DIST_DIR = resolve(WEB_ROOT, "dist");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  resetComposerDraftStoreForTests({ clearStorage: true });
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.NOUS_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

describe("Wave 0B · Cold-Boot Bundle Splitting, Route ErrorBoundary & 60fps Perf Hardening", () => {
  it("restricts MarkdownRenderer highlight.js to a curated subset with detect:false and safe unknown-fence fallback", () => {
    const langKeys = Object.keys(MARKDOWN_HIGHLIGHT_LANGUAGES);
    expect(langKeys.length).toBeGreaterThanOrEqual(24);
    expect(langKeys.length).toBeLessThanOrEqual(32);

    for (const required of [
      "bash",
      "c",
      "cpp",
      "css",
      "diff",
      "dockerfile",
      "go",
      "graphql",
      "xml",
      "ini",
      "java",
      "javascript",
      "json",
      "kotlin",
      "markdown",
      "python",
      "rust",
      "scss",
      "sql",
      "swift",
      "typescript",
      "yaml",
      "plaintext",
    ]) {
      expect(langKeys).toContain(required);
    }

    for (const obscure of [
      "mathematica",
      "coq",
      "fortran",
      "brainfuck",
      "isbl",
      "gml",
      "sqf",
      "1c",
      "maxima",
    ]) {
      expect(langKeys).not.toContain(obscure);
    }

    // Known languages & aliases highlight cleanly; unknown fences fall back safely without throwing
    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: [
          "```ts",
          "const answer: number = 42;",
          "```",
          "",
          "```toml",
          'name = "nous"',
          "```",
          "",
          "```totally_unknown_lang",
          "raw fallback text",
          "```",
        ].join("\n"),
        eventId: "ev_wave0b_md",
        theme: "dark",
      }),
    );
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("raw fallback text");

    const mdSrc = readSrc("components/MarkdownRenderer.tsx");
    expect(mdSrc).toContain("languages: MARKDOWN_HIGHLIGHT_LANGUAGES");
    expect(mdSrc).not.toMatch(/detect:\s*true/);
  });

  it("moves Diff CSS out of root index.css into lazy DiffViewerPanel and wires lazy modals/views + route ErrorBoundary", () => {
    const indexCss = readSrc("styles/index.css");
    const diffPanelSrc = readSrc("components/DiffViewerPanel.tsx");
    const appSrc = readSrc("App.tsx");
    const centerSrc = readSrc("components/layout/CenterStage.tsx");
    const modalsSrc = readSrc("components/layout/CockpitModals.tsx");
    const swimlanesSrc = readSrc("components/conversation/SubagentSwimlanes.tsx");

    expect(indexCss).not.toContain("@git-diff-view/react/styles/diff-view-pure.css");
    expect(diffPanelSrc).toContain('import "@git-diff-view/react/styles/diff-view-pure.css"');

    // Lazy splits in App.tsx, CenterStage.tsx, CockpitModals.tsx, SubagentSwimlanes.tsx
    expect(appSrc).toContain('import("./views/SpotlightHudView.js")');
    expect(appSrc).toContain('import("./components/layout/NeedsYouDrawer.js")');
    expect(centerSrc).toContain('import("../../views/NeedsYouView.js")');
    expect(centerSrc).toContain('import("../race/RaceOverviewDiffView.js")');
    expect(centerSrc).toContain('testId="route-error-boundary-fallback"');
    expect(centerSrc).toContain("key={routeBoundaryKey}");
    expect(modalsSrc).toContain('import("../CommandPalette.js")');
    expect(modalsSrc).toContain('import("../MultiBotBroadcastModal.js")');
    expect(modalsSrc).toContain('import("../GlobalSearchModal.js")');
    expect(modalsSrc).toContain('import("../CreateEntityModals.js")');
    expect(swimlanesSrc).toContain('import("./SubagentDetailDrawer.js")');

    // If dist/index.html is built, verify critical initial gzip budget & zero obscure grammars in vendor-markdown
    const indexHtmlPath = join(WEB_DIST_DIR, "index.html");
    if (existsSync(indexHtmlPath)) {
      const html = readFileSync(indexHtmlPath, "utf8");
      const refs = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]!);
      let criticalGzBytes = 0;
      for (const ref of refs) {
        const full = join(WEB_DIST_DIR, ref);
        if (existsSync(full)) {
          criticalGzBytes += gzipSync(readFileSync(full)).length;
        }
      }
      expect(criticalGzBytes).toBeLessThan(350 * 1024);

      const assetsDir = join(WEB_DIST_DIR, "assets");
      const vendorMd = readdirSync(assetsDir).find(
        (f) => f.startsWith("vendor-markdown-") && f.endsWith(".js"),
      );
      if (vendorMd) {
        const vendorMdBuf = readFileSync(join(assetsDir, vendorMd));
        expect(gzipSync(vendorMdBuf).length).toBeLessThan(120 * 1024);
        const vendorMdText = vendorMdBuf.toString("utf8");
        expect(vendorMdText).not.toContain("vendor-diff-");
        expect(vendorMdText).not.toContain("brainfuck");
        expect(vendorMdText).not.toContain("wolfram");
        expect(vendorMdText).not.toContain("fortran");
        expect(vendorMdText).not.toContain("isbl");
      }
    }
  });

  it("enforces structural perf contracts for keystroke stability, primitive draft snapshots, SideChat gating, 1x LiveTurn renders, and throttled scroll", () => {
    // 1. Keystroke stability in useConversationActions
    const actionsSrc = readSrc("components/conversation/useConversationActions.ts");
    const startRollbackMatch = actionsSrc.match(
      /const startRollbackEdit = useCallback\([\s\S]*?\n\s*\],\n\s*\);/,
    );
    expect(startRollbackMatch).toBeTruthy();
    expect(startRollbackMatch![0]).toContain("promptRef.current");
    expect(startRollbackMatch![0]).toContain("attachmentsRef.current");
    const depsBlock = startRollbackMatch![0].slice(startRollbackMatch![0].lastIndexOf("["));
    expect(depsBlock).not.toMatch(/\bprompt\b/);
    expect(actionsSrc).toContain("stableHeaderActions");
    for (const fnName of [
      "handleSaveTitle",
      "handleRefreshTitleFromGoal",
      "handleQuickUpgradeToWorkstream",
      "handleSaveWorkstreamLink",
      "handleDetachWorkstream",
      "handleConfirmFork",
    ]) {
      expect(actionsSrc).toContain(`${fnName}: stableHeaderActions.${fnName}`);
    }

    // 2. Primitive boolean snapshot in composer-drafts.ts
    const draftsSrc = readSrc("lib/composer-drafts.ts");
    expect(draftsSrc).toContain("hasAnyComposerDraft(sessionIds)");
    expect(draftsSrc).not.toContain("getComposerDraftStoreVersion");
    setSessionComposerDraft("sess_x", { text: "hi", attachments: [] });
    expect(hasAnyComposerDraft("sess_x")).toBe(true);
    expect(hasAnyComposerDraft("sess_y")).toBe(false);
    expect(hasAnyComposerDraft(["sess_y", "sess_x"])).toBe(true);
    clearSessionComposerDraft("sess_x");
    expect(hasAnyComposerDraft("sess_x")).toBe(false);

    // 3. InspectorSidechatPane uses useSessionStreamMeta & gates REST fetches on active
    const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
    expect(sidechatSrc).toContain("useSessionStreamMeta(active ? parentSessionId : null)");
    expect(sidechatSrc).toContain("if (!active) return;");
    expect(sidechatSrc).toContain("if (!active || !activeSidechat?.id) return;");

    // 4. ActiveLiveTurnSlot avoids setRetainedState during active streaming
    const liveSlotSrc = readSrc("components/conversation/ActiveLiveTurnSlot.tsx");
    expect(liveSlotSrc).toContain("function useRetainedLiveStringSlice");
    expect(liveSlotSrc).toContain("if (value) return;");

    // 5. useConversationStream throttles anchor capture via rAF & debounces scroll persistence
    const streamSrc = readSrc("components/conversation/useConversationStream.ts");
    expect(SCROLL_SNAPSHOT_PERSIST_DEBOUNCE_MS).toBe(120);
    expect(streamSrc).toContain("scheduleReadingBlockAnchorCapture()");
    expect(streamSrc).toContain("scheduleDebouncedScrollPersist()");
  });

  it("verifies runtime behavior in Chromium: keystroke stability, draft isolation, hidden SideChat silence, 1x LiveTurn renders + zero white flash, and rAF scroll throttling", async (ctx) => {
    const { chromium } = await import("playwright-core");
    const executablePath = findChromiumExecutable();
    let browser;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
    } catch (err) {
      console.warn("[wave0b runtime test] Chromium unavailable, skipping browser checks:", err);
    }
    if (!browser) {
      ctx.skip();
      return;
    }
    cleanups.push(() => browser.close());

    const cacheDir = mkdtempSync(join(tmpdir(), "nous-vite-wave0b-"));
    cleanups.push(() => {
      try {
        rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // Ignore transient cleanup error
      }
    });

    const { createServer: createViteServer } = await import("vite");
    const { default: reactPlugin } = await import("@vitejs/plugin-react");

    const viteServer = await createViteServer({
      root: WEB_ROOT,
      mode: "development",
      configFile: false,
      cacheDir,
      define: { "process.env.NODE_ENV": '"development"' },
      optimizeDeps: {
        holdUntilCrawlEnd: true,
        esbuildOptions: { define: { "process.env.NODE_ENV": '"development"' } },
      },
      server: { port: 0, host: "127.0.0.1", strictPort: false },
      logLevel: "error",
      plugins: [
        {
          name: "nous-wave0b-perf-harness",
          enforce: "pre" as const,
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url === "/__wave0b-harness.html") {
                try {
                  const rawHtml = `<!doctype html><html><body><div id="root"></div><script type="module" src="/__wave0b-harness.tsx"></script></body></html>`;
                  const html = await server.transformIndexHtml(req.url, rawHtml);
                  res.setHeader("Content-Type", "text/html; charset=utf-8");
                  res.end(html);
                } catch (err) {
                  next(err);
                }
                return;
              }
              next();
            });
          },
          resolveId(id) {
            if (id === "/__wave0b-harness.tsx") return "\0__wave0b-harness.tsx";
            return null;
          },
          load(id) {
            if (id !== "\0__wave0b-harness.tsx") return null;
            return `
              import React, { Profiler, useEffect, useRef, useState } from "react";
              import { createRoot } from "react-dom/client";
              import { ConfirmProvider } from "/src/components/ConfirmDialog.tsx";
              import { ActiveLiveTurnSlot } from "/src/components/conversation/ActiveLiveTurnSlot.tsx";
              import { useConversationActions } from "/src/components/conversation/useConversationActions.ts";
              import { useConversationStream } from "/src/components/conversation/useConversationStream.ts";
              import { InspectorSidechatPane } from "/src/components/inspector/InspectorSidechatPane.tsx";
              import {
                setSessionComposerDraft,
                useHasSessionDraft,
                resetComposerDraftStoreForTests,
              } from "/src/lib/composer-drafts.ts";
              import { liveStreamStore } from "/src/lib/live-stream-store.ts";

              window.__fetchCalls = [];
              window.fetch = async (input) => {
                const url = String(input);
                window.__fetchCalls.push(url);
                if (url.includes("/sidechats")) {
                  return new Response(JSON.stringify({ sidechats: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (url.includes("/events")) {
                  return new Response(JSON.stringify({ events: [], hasMore: false }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (url.includes("/rollover-chain")) {
                  return new Response(JSON.stringify({ chainId: "c1", rootSessionId: "sess_scroll", rolloverCount: 0, generations: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response(JSON.stringify({ providers: [], jobs: [], races: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
              };

              const baseBot = {
                id: "bot_1",
                slug: "perf-bot",
                name: "PerfBot",
                defaultNodeId: "node_1",
                defaultProvider: "codex",
                defaultModel: "gpt-5.4",
                defaultEffort: "medium",
                permissionPolicy: "L1",
                homeDir: "/workspace",
              };
              const baseNode = {
                id: "node_1",
                name: "local",
                platform: "linux",
                arch: "x64",
                status: "online",
                lastHeartbeat: Date.now(),
                capabilities: { acpProviders: ["codex"], osSandbox: "none", cow: "none", herdrCore: false, agentBrowser: false },
              };
              const makeSess = (id) => ({
                id,
                botId: "bot_1",
                nodeId: "node_1",
                title: "Session " + id,
                provider: "codex",
                model: "gpt-5.4",
                effort: "medium",
                generation: 1,
                status: "idle",
                turnCount: 2,
                totalInputTokens: 100,
                totalCachedTokens: 0,
                totalOutputTokens: 20,
                createdAt: Date.now() - 5000,
                updatedAt: Date.now() - 1000,
              });

              // 1. Draft isolation probes
              window.__draftRenders = { a: 0, b: 0 };
              function DraftProbe({ sid, label }) {
                const has = useHasSessionDraft(sid);
                window.__draftRenders[label] += 1;
                return React.createElement("span", { "data-testid": "draft-" + label }, String(has));
              }

              // 2. Keystroke stability probe on useConversationActions
              window.__actionsApi = null;
              window.__callbackSnapshots = [];
              function ActionsKeystrokeProbe() {
                const session = useRef(makeSess("sess_keys")).current;
                const bots = useRef([baseBot]).current;
                const turns = useRef([]).current;
                const activeStreamSessionIdRef = useRef("sess_keys");
                const rolloverChainRef = useRef(null);
                const loadedEarlierRef = useRef(false);
                const userAtBottomRef = useRef(true);
                const lastProcessedLiveRolloverKeyRef = useRef("");
                const noop = useRef(() => {}).current;
                const actions = useConversationActions({
                  hubUrl: "http://127.0.0.1:8787",
                  session,
                  bot: baseBot,
                  node: baseNode,
                  bots,
                  effectiveCwd: "/workspace",
                  isRunning: false,
                  turns,
                  activeStreamSessionId: "sess_keys",
                  activeStreamSessionIdRef,
                  rolloverChainRef,
                  loadedEarlierRef,
                  userAtBottomRef,
                  lastProcessedLiveRolloverKeyRef,
                  setOptimisticMsg: noop,
                  onUserSubmittedMessage: noop,
                  performSeamlessRolloverHandoff: noop,
                  onRefresh: noop,
                  onOpenInspector: noop,
                  onCreateNewSessionForBot: noop,
                });
                window.__actionsApi = actions;
                window.__callbackSnapshots.push({
                  prompt: actions.prompt,
                  startRollbackEdit: actions.startRollbackEdit,
                  handleSaveTitle: actions.handleSaveTitle,
                  handleRefreshTitleFromGoal: actions.handleRefreshTitleFromGoal,
                  handleQuickUpgradeToWorkstream: actions.handleQuickUpgradeToWorkstream,
                  handleSaveWorkstreamLink: actions.handleSaveWorkstreamLink,
                  handleDetachWorkstream: actions.handleDetachWorkstream,
                  handleConfirmFork: actions.handleConfirmFork,
                });
                return React.createElement("div", { "data-testid": "actions-prompt" }, actions.prompt);
              }

              // 3. Hidden SideChat probe
              window.__sidechatCommits = 0;
              window.__setSidechatControl = null;
              function SidechatProbe() {
                const [ctrl, setCtrl] = useState({ active: false, sessId: "sess_sc_1" });
                window.__setSidechatControl = setCtrl;
                const sess = React.useMemo(() => makeSess(ctrl.sessId), [ctrl.sessId]);
                return React.createElement(
                  Profiler,
                  { id: "hidden-sidechat", onRender: () => { window.__sidechatCommits += 1; } },
                  React.createElement(InspectorSidechatPane, {
                    hubUrl: "http://127.0.0.1:8787",
                    theme: "dark",
                    active: ctrl.active,
                    session: sess,
                    bot: baseBot,
                    node: baseNode,
                    onOpenFile: () => {},
                  }),
                );
              }

              // 4. ActiveLiveTurnSlot 1x render + zero white flash probe
              window.__liveTurnCommits = 0;
              function LiveTurnProbe() {
                return React.createElement(
                  Profiler,
                  { id: "live-turn-slot", onRender: () => { window.__liveTurnCommits += 1; } },
                  React.createElement(ActiveLiveTurnSlot, {
                    sessionId: "sess_live_1x",
                    useLiveStore: true,
                    isRunning: true,
                    hasOptimisticMsg: false,
                    botName: "PerfBot",
                    theme: "dark",
                    anchoredTurnStartMs: Date.now() - 1000,
                    explicitElapsedMs: 1000,
                    onOpenFile: () => {},
                  }),
                );
              }

              // 5. Scroll throttling probe on useConversationStream
              window.__scrollProbeApi = null;
              function ScrollThrottleProbe() {
                const session = useRef(makeSess("sess_scroll")).current;
                const childSessions = useRef([]).current;
                const onCleanSessionResetRef = useRef(() => {});
                const noop = useRef(() => {}).current;
                const stream = useConversationStream({
                  hubUrl: "http://127.0.0.1:8787",
                  session,
                  childSessions,
                  eventTick: 0,
                  lastEventSessionId: null,
                  reconnectTick: 0,
                  onRefresh: noop,
                  onCleanSessionResetRef,
                });
                window.__scrollProbeApi = stream;
                return React.createElement(
                  "div",
                  {
                    ref: stream.scrollContainerRef,
                    "data-testid": "scroll-probe-container",
                    onScroll: stream.handleContainerScroll,
                    style: { height: 200, overflowY: "auto" },
                  },
                  React.createElement("div", { "data-turn-index": "1", style: { height: 400 } }, "Turn 1"),
                  React.createElement("div", { "data-turn-index": "2", style: { height: 400 } }, "Turn 2"),
                );
              }

              window.__liveStreamStore = liveStreamStore;
              window.__setSessionComposerDraft = setSessionComposerDraft;
              window.__resetComposerDraftStoreForTests = resetComposerDraftStoreForTests;

              const root = createRoot(document.getElementById("root"));
              root.render(
                React.createElement(
                  ConfirmProvider,
                  null,
                  React.createElement(DraftProbe, { sid: "sess_a", label: "a" }),
                  React.createElement(DraftProbe, { sid: "sess_b", label: "b" }),
                  React.createElement(ActionsKeystrokeProbe),
                  React.createElement(SidechatProbe),
                  React.createElement(LiveTurnProbe),
                  React.createElement(ScrollThrottleProbe),
                ),
              );
              window.__wave0bReady = true;
            `;
          },
        },
        reactPlugin(),
      ],
    });

    await viteServer.listen();
    cleanups.push(() => viteServer.close());
    await viteServer.transformRequest("/__wave0b-harness.tsx");
    const addr = viteServer.httpServer?.address();
    const port = typeof addr === "object" && addr ? addr.port : 5173;

    const page = await browser.newPage();
    cleanups.push(() => page.close());
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto(`http://127.0.0.1:${port}/__wave0b-harness.html`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    await page.waitForFunction(
      () => (window as unknown as { __wave0bReady?: boolean }).__wave0bReady === true,
      null,
      { timeout: 60_000 },
    );
    await page.waitForTimeout(250);
    expect(pageErrors).toEqual([]);

    const results = await page.evaluate(async () => {
      const w = window as unknown as Record<string, any>;
      const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

      // --- Check 1: Draft isolation ---
      w.__resetComposerDraftStoreForTests({ clearStorage: true });
      await tick(20);
      w.__draftRenders = { a: 0, b: 0 };
      w.__setSessionComposerDraft("sess_a", { text: "h", attachments: [] });
      await tick(20);
      w.__setSessionComposerDraft("sess_a", { text: "he", attachments: [] });
      await tick(20);
      w.__setSessionComposerDraft("sess_a", { text: "hel", attachments: [] });
      await tick(20);
      w.__setSessionComposerDraft("sess_a", { text: "hello", attachments: [] });
      await tick(20);
      const draftCheck = { ...w.__draftRenders };

      // --- Check 2: Keystroke callback reference stability ---
      w.__callbackSnapshots = [];
      for (const nextText of ["a", "ab", "abc", "abcd"]) {
        w.__actionsApi.setPromptState(nextText);
        await tick(20);
      }
      const snaps = w.__callbackSnapshots;
      const firstSnap = snaps[0];
      const allCallbacksStable =
        snaps.length >= 4 &&
        snaps.every(
          (s: any) =>
            s.startRollbackEdit === firstSnap.startRollbackEdit &&
            s.handleSaveTitle === firstSnap.handleSaveTitle &&
            s.handleRefreshTitleFromGoal === firstSnap.handleRefreshTitleFromGoal &&
            s.handleQuickUpgradeToWorkstream === firstSnap.handleQuickUpgradeToWorkstream &&
            s.handleSaveWorkstreamLink === firstSnap.handleSaveWorkstreamLink &&
            s.handleDetachWorkstream === firstSnap.handleDetachWorkstream &&
            s.handleConfirmFork === firstSnap.handleConfirmFork,
        );

      // --- Check 3: Hidden SideChat silence on 60fps main deltas & session switch ---
      w.__fetchCalls = [];
      w.__sidechatCommits = 0;
      for (let i = 0; i < 20; i++) {
        w.__liveStreamStore.appendTextBatch({ sess_sc_1: `chunk_${i} ` });
        await tick(5);
      }
      const sidechatCommitsDuringDeltas = w.__sidechatCommits;

      // Switch session while hidden -> must NOT fire /sidechats REST call
      w.__setSidechatControl({ active: false, sessId: "sess_sc_2" });
      await tick(40);
      const hiddenSidechatFetches = w.__fetchCalls.filter((u: string) => u.includes("/sidechats")).length;

      // Reveal SideChat -> MUST immediately fetch /sidechats for sess_sc_2
      w.__setSidechatControl({ active: true, sessId: "sess_sc_2" });
      await tick(50);
      const activeSidechatFetches = w.__fetchCalls.filter(
        (u: string) => u.includes("/sidechats") && u.includes("sess_sc_2"),
      ).length;

      // --- Check 4: ActiveLiveTurnSlot 1x render per delta + zero white flash ---
      // Warm up initial non-empty delta so MarkdownRenderer mounts once, then pump 8 streaming deltas
      w.__liveStreamStore.appendTextBatch({ sess_live_1x: "init " });
      await tick(30);
      w.__liveTurnCommits = 0;
      for (let i = 0; i < 8; i++) {
        w.__liveStreamStore.appendTextBatch({ sess_live_1x: `tok_${i} ` });
        await tick(25);
      }
      const commitsFor8Deltas = w.__liveTurnCommits;
      const textDuringStream =
        document.querySelector('[data-testid="assistant-turn-shell"]')?.textContent ?? "";

      // Clear live buffers before durable hydration arrives -> retained text must stay visible (0 white flash)
      w.__liveStreamStore.clearSessionLiveBuffers("sess_live_1x");
      await tick(30);
      const textAfterClearBeforeDurable =
        document.querySelector('[data-testid="assistant-turn-shell"]')?.textContent ?? "";

      // --- Check 5: handleContainerScroll rAF anchor throttling & debounced persist ---
      const container = document.querySelector('[data-testid="scroll-probe-container"]') as HTMLElement;
      let queryCalls = 0;
      const origQsa = container.querySelectorAll.bind(container);
      container.querySelectorAll = ((sel: string) => {
        queryCalls += 1;
        return origQsa(sel);
      }) as typeof container.querySelectorAll;

      for (let i = 0; i < 12; i++) {
        container.scrollTop = 20 + i * 10;
        w.__scrollProbeApi.handleContainerScroll();
      }
      const syncQueryCallsDuring12Scrolls = queryCalls;

      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterRafQueryCalls = queryCalls;

      await tick(180);
      const afterDebounceQueryCalls = queryCalls;

      return {
        draftCheck,
        snapshotCount: snaps.length,
        allCallbacksStable,
        sidechatCommitsDuringDeltas,
        hiddenSidechatFetches,
        activeSidechatFetches,
        commitsFor8Deltas,
        textDuringStream,
        textAfterClearBeforeDurable,
        syncQueryCallsDuring12Scrolls,
        afterRafQueryCalls,
        afterDebounceQueryCalls,
      };
    });

    expect(pageErrors).toEqual([]);
    // 1. Draft isolation: sess_a flipped false->true once, unaffected sess_b rendered 0 times!
    expect(results.draftCheck.a).toBe(1);
    expect(results.draftCheck.b).toBe(0);
    // 2. Typing keeps startRollbackEdit & all 6 header callbacks referentially identical!
    expect(results.snapshotCount).toBeGreaterThanOrEqual(4);
    expect(results.allCallbacksStable).toBe(true);
    // 3. Hidden SideChat: 0 re-renders on main deltas, 0 REST fetches while hidden, >=1 fetch when revealed!
    expect(results.sidechatCommitsDuringDeltas).toBe(0);
    expect(results.hiddenSidechatFetches).toBe(0);
    expect(results.activeSidechatFetches).toBeGreaterThanOrEqual(1);
    // 4. ActiveLiveTurnSlot: 1 render per delta (8 commits for 8 deltas, NOT 16!) + zero white flash!
    expect(results.commitsFor8Deltas).toBe(8);
    expect(results.textDuringStream).toContain("tok_7");
    expect(results.textAfterClearBeforeDurable).toContain("tok_7");
    // 5. handleContainerScroll: 0 synchronous querySelectorAll DOM walks across 12 scroll events,
    //    coalesced into a single rAF anchor capture (1-2 selector queries) + 1 debounced persist!
    expect(results.syncQueryCallsDuring12Scrolls).toBe(0);
    expect(results.afterRafQueryCalls).toBeGreaterThanOrEqual(1);
    expect(results.afterRafQueryCalls).toBeLessThanOrEqual(2);
    expect(results.afterDebounceQueryCalls).toBeGreaterThan(results.afterRafQueryCalls);
    expect(results.afterDebounceQueryCalls).toBeLessThanOrEqual(4);
  }, 90_000);
});
