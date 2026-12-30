import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { GlobalSearchModal } from "./components/GlobalSearchModal.js";
import { MarkdownRenderer } from "./components/MarkdownRenderer.js";
import { RaceOverviewDiffView } from "./components/race/RaceOverviewDiffView.js";
import { RaceStageBar } from "./components/race/RaceStageBar.js";
import { RaceSwimlaneCard } from "./components/race/RaceSwimlaneCard.js";
import type { SessionRaceRecord } from "./lib/api.js";
import { createLiveStreamStore } from "./lib/live-stream-store.js";
import { NodesView } from "./views/NodesView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SRC_ROOT, "..");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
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

/**
 * Advances past a string literal, template literal, or comment starting at `idx`.
 * Returns the index immediately after the construct, or `-1` if none starts at `idx`.
 */
function skipJsToken(source: string, idx: number): number {
  const ch = source[idx];
  const next = source[idx + 1];
  if (ch === "/" && next === "/") {
    const nl = source.indexOf("\n", idx + 2);
    return nl < 0 ? source.length : nl + 1;
  }
  if (ch === "/" && next === "*") {
    const end = source.indexOf("*/", idx + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (ch === "'" || ch === '"') {
    let i = idx + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === ch) return i + 1;
      i += 1;
    }
    return source.length;
  }
  if (ch === "`") {
    let i = idx + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === "$" && source[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < source.length && depth > 0) {
          const skipped = skipJsToken(source, i);
          if (skipped >= 0) {
            i = skipped;
            continue;
          }
          if (source[i] === "{") depth += 1;
          else if (source[i] === "}") depth -= 1;
          i += 1;
        }
        continue;
      }
      if (source[i] === "`") return i + 1;
      i += 1;
    }
    return source.length;
  }
  return -1;
}

/**
 * Fail-fast helper that injects a statement at the start of a named function's body.
 * Survives parameter/prop refactors and throws a clear diagnostic if the anchor drifts.
 */
function injectAtFunctionBodyStart(
  source: string,
  fnName: string,
  statement: string,
  fileLabel: string,
): string {
  const re = new RegExp(`\\bfunction\\s+${fnName}\\s*\\(`, "g");
  const matches = [...source.matchAll(re)];
  if (matches.length !== 1) {
    throw new Error(
      `Profiler harness failed in ${fileLabel}: expected exactly 1 "function ${fnName}(" declaration, found ${matches.length}`,
    );
  }
  const openParenIdx = source.indexOf("(", matches[0]!.index!);
  let i = openParenIdx + 1;
  let parenDepth = 1;
  while (i < source.length && parenDepth > 0) {
    const skipped = skipJsToken(source, i);
    if (skipped >= 0) {
      i = skipped;
      continue;
    }
    if (source[i] === "(") parenDepth += 1;
    else if (source[i] === ")") parenDepth -= 1;
    i += 1;
  }
  if (parenDepth !== 0) {
    throw new Error(
      `Profiler harness failed in ${fileLabel}: unbalanced parameter list for "function ${fnName}("`,
    );
  }
  while (i < source.length && /\s/.test(source[i]!)) i += 1;
  if (source[i] !== "{") {
    throw new Error(
      `Profiler harness failed in ${fileLabel}: expected "{" body immediately after "function ${fnName}(...)", found "${source.slice(i, i + 24)}"`,
    );
  }
  return `${source.slice(0, i + 1)}\n  ${statement}\n${source.slice(i + 1)}`;
}

/**
 * Fail-fast helper that wraps a single self-closing JSX element `<TagName ... />`
 * regardless of prop formatting, throwing immediately if the element is missing,
 * duplicated, or no longer self-closing.
 */
function wrapSelfClosingJsxElement(
  source: string,
  tagName: string,
  openWrap: string,
  closeWrap: string,
  fileLabel: string,
): string {
  const re = new RegExp(`<${tagName}(?=[\\s/>])`, "g");
  const matches = [...source.matchAll(re)];
  if (matches.length !== 1) {
    throw new Error(
      `Profiler harness failed in ${fileLabel}: expected exactly 1 <${tagName} .../> element, found ${matches.length}`,
    );
  }
  const start = matches[0]!.index!;
  let i = start + 1 + tagName.length;
  let braceDepth = 0;
  while (i < source.length) {
    const skipped = skipJsToken(source, i);
    if (skipped >= 0) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (braceDepth === 0) {
      if (ch === "/" && source[i + 1] === ">") {
        const end = i + 2;
        return `${source.slice(0, start)}${openWrap}${source.slice(start, end)}${closeWrap}${source.slice(end)}`;
      }
      if (ch === ">") {
        throw new Error(
          `Profiler harness failed in ${fileLabel}: <${tagName}> is no longer a self-closing JSX element`,
        );
      }
    }
    i += 1;
  }
  throw new Error(
    `Profiler harness failed in ${fileLabel}: unterminated <${tagName} JSX element`,
  );
}

function makeSampleRace(): SessionRaceRecord {
  return {
    id: "race_ux_001",
    title: "Refactor Parser Race",
    initialPrompt: "Optimize parser",
    sourceSessionId: null,
    sourceTurnIndex: null,
    parentSessionId: "sess_parent",
    workstreamId: null,
    projectId: null,
    isolationMode: "auto_isolated",
    blindMode: false,
    blindRevealedAt: null,
    status: "running",
    winnerLaneId: null,
    winnerSessionId: null,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_010_000,
    pendingApprovalsCount: 0,
    lanes: [
      {
        raceId: "race_ux_001",
        laneId: "lane_a",
        laneIndex: 0,
        label: "Bot A (claude)",
        blindAlias: "Candidate A",
        botId: "bot_1",
        botName: "Bot A",
        nodeId: "node_1",
        sessionId: "sess_a",
        provider: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        worktreeId: "wt_a",
        worktreePath: "/repo/.wt/a",
        branchName: "race/a",
        status: "active",
        eliminatedAt: null,
        eliminatedReason: null,
        createdAt: 1_750_000_000_000,
        sessionStatus: "running",
        elapsedMs: 4_200,
        totalInputTokens: 1_200,
        totalCachedTokens: 400,
        totalOutputTokens: 300,
        pendingApprovalsCount: 0,
        filesChanged: 1,
        additions: 12,
        deletions: 3,
      },
      {
        raceId: "race_ux_001",
        laneId: "lane_b",
        laneIndex: 1,
        label: "Bot B (codex)",
        blindAlias: "Candidate B",
        botId: "bot_1",
        botName: "Bot B",
        nodeId: "node_1",
        sessionId: "sess_b",
        provider: "codex",
        model: "gpt-5.4",
        effort: "medium",
        worktreeId: "wt_b",
        worktreePath: "/repo/.wt/b",
        branchName: "race/b",
        status: "active",
        eliminatedAt: null,
        eliminatedReason: null,
        createdAt: 1_750_000_000_000,
        sessionStatus: "idle",
        elapsedMs: 2_800,
        totalInputTokens: 900,
        totalCachedTokens: 200,
        totalOutputTokens: 250,
        pendingApprovalsCount: 0,
        filesChanged: 1,
        additions: 8,
        deletions: 1,
      },
    ],
  };
}

describe("@nous/web Visual Design, WCAG Contrast, Windows Titlebar, Responsive, 60fps Perf & Race UX", () => {
  it("defines the unified z-index scale and Windows custom-titlebar modal/popover offsets", () => {
    const indexCss = readSrc("styles/index.css");
    for (const token of [
      "--z-drawer:",
      "--z-modal-overlay:",
      "--z-modal:",
      "--z-popover:",
      "--z-confirm:",
      "--z-titlebar:",
      "--z-lightbox:",
    ]) {
      expect(indexCss).toContain(token);
    }
    expect(indexCss).toContain("z-index: var(--z-popover);");
    expect(indexCss).toContain("z-index: var(--z-modal-overlay);");
    expect(indexCss).toContain("z-index: var(--z-modal);");

    const chromeCss = readSrc("styles/desktop-chrome-v2.css");
    expect(chromeCss).toContain("z-index: var(--z-titlebar, 100);");
    expect(chromeCss).toContain('html[data-custom-titlebar="true"] .radix-overlay');
    expect(chromeCss).toContain('html[data-custom-titlebar="true"] .radix-content');
    expect(chromeCss).toContain("top: calc(50% + var(--custom-titlebar-height) / 2)");
    expect(chromeCss).toContain("max-height: calc(100vh - var(--custom-titlebar-height) - 32px)");

    const quotaSrc = readSrc("components/ProviderQuotaPopover.tsx");
    expect(quotaSrc).toContain("collisionPadding={{ top: 42, right: 12, bottom: 12, left: 12 }}");

    // NodeDoctorModal, LifecycleHooksStudio, QuickKnowledgeCaptureModal must not hardcode z-index above radix-menu
    const doctorSrc = readSrc("components/NodeDoctorModal.tsx");
    expect(doctorSrc).not.toContain("zIndex: 70");
    expect(doctorSrc).not.toContain("zIndex: 71");

    const hooksSrc = readSrc("components/LifecycleHooksStudio.tsx");
    expect(hooksSrc).not.toContain("zIndex: 70");
    expect(hooksSrc).not.toContain("zIndex: 71");

    const captureSrc = readSrc("components/QuickKnowledgeCaptureModal.tsx");
    expect(captureSrc).not.toContain("zIndex: 120");
    expect(captureSrc).not.toContain("zIndex: 121");
    expect(captureSrc).toContain('className="radix-overlay"');
    expect(captureSrc).toContain('className="radix-content"');
  });

  it("defines dark-mode WCAG AA contrast tokens and eliminates broken CSS classes and undefined tokens", () => {
    const indexCss = readSrc("styles/index.css");
    expect(indexCss).toContain("--accent-primary-fg: #ffffff;");
    expect(indexCss).toContain("--accent-primary-fg: #090a0d;");
    expect(indexCss).toContain("--status-warn-fg: #ffffff;");
    expect(indexCss).toContain("--status-warn-fg: #090a0d;");
    expect(indexCss).toContain("--accent-info: #0284c7;");
    expect(indexCss).toContain("--accent-info: #38bdf8;");
    expect(indexCss).toContain("--accent-delegation: #7c3aed;");
    expect(indexCss).toContain("--accent-delegation: #c4b5fd;");
    expect(indexCss).toContain("--diff-add-widget-color--: var(--accent-primary-fg);");
    expect(indexCss).toContain(".ui-select-sm");

    const sidechatCss = readSrc("styles/sidechat-v2.css");
    expect(sidechatCss).toContain("color: var(--accent-primary-fg);");

    const sidebarSrc = readSrc("components/layout/CockpitSidebar.tsx");
    expect(sidebarSrc).toContain('color: "var(--status-warn-fg)"');

    const decisionSrc = readSrc("components/DecisionCard.tsx");
    expect(decisionSrc).toContain('color="var(--accent-primary-fg)"');

    // No undefined var(--border-subtle) in CustomQuotaProvidersSection or TurnBlock
    expect(readSrc("components/CustomQuotaProvidersSection.tsx")).not.toContain("var(--border-subtle)");
    expect(readSrc("components/conversation/TurnBlock.tsx")).not.toContain("var(--border-subtle)");

    // No broken .ui-card in WorkstreamTraceTab
    const traceTabSrc = readSrc("views/workstream/WorkstreamTraceTab.tsx");
    expect(traceTabSrc).not.toContain('className="ui-card"');
    expect(traceTabSrc).toContain('className="nous-card"');

    // No frozen .spin in FederationDashboardPanel, LifecycleHooksStudio, NodeDoctorModal
    for (const rel of [
      "components/FederationDashboardPanel.tsx",
      "components/LifecycleHooksStudio.tsx",
      "components/NodeDoctorModal.tsx",
    ]) {
      const src = readSrc(rel);
      expect(src).not.toMatch(/className="spin"/);
      expect(src).not.toMatch(/"spin" : undefined/);
      expect(src).toContain("nous-spin");
    }

    // Zero <select className="ui-input"> across target files
    for (const rel of [
      "views/ObservatoryView.tsx",
      "components/LifecycleHooksStudio.tsx",
      "components/CustomQuotaProvidersSection.tsx",
      "components/QuickKnowledgeCaptureModal.tsx",
      "components/PromptTemplateManagerModal.tsx",
    ]) {
      const src = readSrc(rel);
      expect(src).not.toMatch(/<select\b[^>]*className=["'][^"']*ui-input[^"']*["']/);
    }
  });

  it("stacks split panes & multi-column form grids cleanly for mobile viewports", () => {
    const viewsCss = readSrc("styles/views-v2.css");
    expect(viewsCss).toContain(".nous-split-pane");
    expect(viewsCss).toContain("@media (max-width: 720px)");
    expect(viewsCss).toContain("@media (max-width: 560px)");
    expect(viewsCss).toContain("@media (max-width: 420px)");

    expect(readSrc("components/PromptTemplateManagerModal.tsx")).toContain('className="nous-split-pane"');
    expect(readSrc("components/KnowledgeHistoryAndDoctorPanel.tsx")).toContain('className="nous-split-pane"');
    expect(readSrc("views/BotHubView.tsx")).toContain('className="nous-form-grid-fallback"');
    expect(readSrc("views/SettingsView.tsx")).toContain('className="nous-form-grid-bookmark"');
    expect(readSrc("components/BotMcpServersCard.tsx")).toContain('className="nous-form-grid-kv"');
    expect(readSrc("components/CronStudioPanel.tsx")).toContain('className="nous-form-grid-2"');
    expect(readSrc("components/MemoryCardsPanel.tsx")).toContain('className="nous-form-grid-2"');
  });

  it("renders NodesView empty state CTA, Race Arena a11y/Radix Popover/colored diff, and non-overlapping Markdown table toolbar", () => {
    const nodesHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodesView, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [],
          projects: [],
          sessions: [],
        }),
      ),
    );
    expect(nodesHtml).toContain('data-testid="nodes-empty-state"');
    expect(nodesHtml).toContain('data-testid="nodes-empty-enroll-btn"');

    const race = makeSampleRace();
    const swimlaneHtml = renderToStaticMarkup(
      createElement(RaceSwimlaneCard, { race, onOpenSession: vi.fn() }),
    );
    expect(swimlaneHtml).toContain('<button type="button" data-testid="race-card-lane-lane_a"');

    const stageHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(RaceStageBar, {
          hubUrl: "http://127.0.0.1:8787",
          race,
          primarySessionId: "sess_a",
          splitSessionId: "sess_b",
          viewMode: "live",
          onChangeViewMode: vi.fn(),
          onSelectPrimarySession: vi.fn(),
          onSelectSplitSession: vi.fn(),
          onRefreshRace: vi.fn(async () => undefined),
          onRefreshSessions: vi.fn(async () => undefined),
        }),
      ),
    );
    expect(stageHtml).toContain('aria-label="淘汰并中止赛道 Bot A (claude)"');
    expect(stageHtml).toContain('aria-label="将 Bot A (claude) 放入左栏"');
    expect(readSrc("components/race/RaceStageBar.tsx")).toContain("@radix-ui/react-popover");
    expect(readSrc("components/race/RaceStageBar.tsx")).toContain("淘汰并中止赛道？");

    const diffSrc = readSrc("components/race/RaceOverviewDiffView.tsx");
    expect(diffSrc).toContain("data-diff-line-kind={kind}");
    expect(diffSrc).toContain("var(--hljs-addition-fg)");
    expect(diffSrc).toContain("var(--hljs-deletion-fg)");
    expect(diffSrc).toContain("var(--accent-info)");

    // Markdown table renders dedicated slim top toolbar above .md-table-scroll (not absolute-positioned over <th>)
    const mdHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |",
        eventId: "md_table_test",
        theme: "light",
      }),
    );
    expect(mdHtml).toContain('data-testid="md-table-toolbar"');
    expect(mdHtml.indexOf('data-testid="md-table-toolbar"')).toBeLessThan(
      mdHtml.indexOf('class="md-table-scroll"'),
    );
    const convCss = readSrc("styles/conversation-v2.css");
    const toolbarCssMatch = convCss.match(/\.nous-table-toolbar\s*\{[^}]*\}/);
    expect(toolbarCssMatch?.[0]).not.toContain("position: absolute");

    // GlobalSearchModal renders cleanly and wires scrollIntoView & inline error state
    const gsHtml = renderToStaticMarkup(
      createElement(GlobalSearchModal, {
        open: true,
        onOpenChange: vi.fn(),
        hubUrl: "http://127.0.0.1:8787",
        sessions: [],
        bots: [],
        workstreams: [],
        onSelectSession: vi.fn(),
        onSelectWorkstream: vi.fn(),
      }),
    );
    expect(gsHtml).toContain('data-testid="global-search-modal"');
    const gsSrc = readSrc("components/GlobalSearchModal.tsx");
    expect(gsSrc).toContain('scrollIntoView({ block: "nearest" })');
    expect(gsSrc).toContain('data-testid="global-search-error"');

    // Observatory 4-column balanced KPI strip + scroll tabs wrapper
    const obsSrc = readSrc("views/ObservatoryView.tsx");
    expect(obsSrc).toContain('className="nous-scroll-tabs-wrap"');
    expect(obsSrc).toContain('data-testid="observatory-budgets-error"');
    expect(obsSrc).toContain('data-testid="observatory-consolidations-error"');
  });

  it("isolates 60fps streaming deltas in LiveStreamStore meta channel (<= 1 meta notification across 60 frames)", () => {
    const store = createLiveStreamStore();
    const sid = "sess_60fps";
    let metaNotifications = 0;
    let leafNotifications = 0;

    const unsubMeta = store.subscribeSessionMeta(sid, () => {
      metaNotifications += 1;
    });
    const unsubLeaf = store.subscribeSession(sid, () => {
      leafNotifications += 1;
    });

    for (let i = 0; i < 60; i++) {
      store.appendTextBatch({ [sid]: `tok_${i} ` });
      store.appendThinkingBatch({ [sid]: `think_${i} ` });
      store.setStreamRates({
        [sid]: { active: true, tokensPerSec: 40 + i, ttftMs: 120 },
      });
    }

    unsubMeta();
    unsubLeaf();

    // Only the initial false -> true transition of hasLiveContent notifies meta listeners!
    expect(metaNotifications).toBe(1);
    expect(leafNotifications).toBe(180);
    expect(store.getSessionSnapshot(sid).liveText).toContain("tok_59");
    expect(store.getSessionMetaSnapshot(sid).hasLiveContent).toBe(true);
  });

  it("React Profiler verifies 60 streaming frames + stopwatch ticks cause <= 2 commits on ConversationStage chrome", async () => {
    // Sanity-check fail-fast diagnostics on instrumentation helpers so anchor drift can never silently pass
    expect(() =>
      injectAtFunctionBodyStart("function Other() {}", "ConversationStageInner", "noop();", "test.tsx"),
    ).toThrow(/expected exactly 1 "function ConversationStageInner\("/);
    expect(() =>
      wrapSelfClosingJsxElement("<div />", "MemoConversationHeader", "<P>", "</P>", "test.tsx"),
    ).toThrow(/expected exactly 1 <MemoConversationHeader/);
    expect(() =>
      wrapSelfClosingJsxElement(
        "<SessionPlanBar /><SessionPlanBar />",
        "SessionPlanBar",
        "<P>",
        "</P>",
        "test.tsx",
      ),
    ).toThrow(/found 2/);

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
      console.warn("[profiler test] Chromium unavailable, skipping browser Profiler check:", err);
      return;
    }
    cleanups.push(() => browser.close());

    const { tmpdir } = await import("node:os");
    const profilerCacheDir = mkdtempSync(join(tmpdir(), "nous-vite-profiler-"));
    cleanups.push(() => {
      try {
        rmSync(profilerCacheDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows transient EBUSY on temp cleanup
      }
    });
    const { createServer: createViteServer } = await import("vite");
    const { default: reactPlugin } = await import("@vitejs/plugin-react");
    const viteServer = await createViteServer({
      root: WEB_ROOT,
      mode: "development",
      configFile: false,
      cacheDir: profilerCacheDir,
      define: { "process.env.NODE_ENV": '"development"' },
      optimizeDeps: {
        holdUntilCrawlEnd: true,
        esbuildOptions: {
          define: { "process.env.NODE_ENV": '"development"' },
        },
      },
      server: { port: 0, host: "127.0.0.1", strictPort: false },
      logLevel: "error",
      plugins: [
        {
          name: "nous-profiler-test-harness",
          enforce: "pre" as const,
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url === "/__profiler-harness.html") {
                try {
                  const rawHtml = `<!doctype html><html><body><div id="root"></div><script type="module" src="/__profiler-harness.tsx"></script></body></html>`;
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
            if (id === "/__profiler-harness.tsx") return "\0__profiler-harness.tsx";
            return null;
          },
          transform(code, id) {
            if (id.endsWith("components/ConversationStage.tsx")) {
              if (code.includes("__NousTestProfiler")) {
                throw new Error(
                  "Profiler harness failed in ConversationStage.tsx: unexpected __NousTestProfiler identifier collision",
                );
              }
              let instrumented = `import { Profiler as __NousTestProfiler } from "react";\n${code}`;
              instrumented = injectAtFunctionBodyStart(
                instrumented,
                "ConversationStageInner",
                "(window as any).__stageInnerRenders = ((window as any).__stageInnerRenders ?? 0) + 1;",
                "ConversationStage.tsx",
              );
              instrumented = wrapSelfClosingJsxElement(
                instrumented,
                "MemoConversationHeader",
                '<__NousTestProfiler id="stage-header" onRender={() => { (window as any).__chromeProfilerCommits = ((window as any).__chromeProfilerCommits ?? 0) + 1; }}>',
                "</__NousTestProfiler>",
                "ConversationStage.tsx",
              );
              instrumented = wrapSelfClosingJsxElement(
                instrumented,
                "SessionPlanBar",
                '<__NousTestProfiler id="stage-planbar" onRender={() => { (window as any).__chromeProfilerCommits = ((window as any).__chromeProfilerCommits ?? 0) + 1; }}>',
                "</__NousTestProfiler>",
                "ConversationStage.tsx",
              );
              return instrumented;
            }
            if (id.endsWith("components/conversation/ActiveLiveTurnSlot.tsx")) {
              return injectAtFunctionBodyStart(
                code,
                "StandaloneLiveBodyLeaf",
                "(window as any).__leafRenders = ((window as any).__leafRenders ?? 0) + 1;",
                "ActiveLiveTurnSlot.tsx",
              );
            }
            return null;
          },
          load(id) {
            if (id !== "\0__profiler-harness.tsx") return null;
            return `
              import React, { Profiler } from "react";
              import { createRoot } from "react-dom/client";
              import { ConfirmProvider } from "/src/components/ConfirmDialog.tsx";
              import { ConversationStage } from "/src/components/ConversationStage.tsx";
              import { liveStreamStore } from "/src/lib/live-stream-store.ts";

              window.fetch = async (input) => {
                const url = String(input);
                if (url.includes("/hydrate")) {
                  return new Response(JSON.stringify({ generatedAt: Date.now(), session, contextMeter: null, events: [], subagentSummaries: [], hasMoreBefore: false, earliestSeq: null, latestSeq: null, activeTurnStartedAt: Date.now() - 1000, rolloverChain: { chainId: "c1", rootSessionId: "sess_prof", rolloverCount: 0, generations: [] }, queuedTurns: { sessionId: "sess_prof", busySendMode: "queue", items: [] }, nativeCapabilities: null, activeWakeups: [], races: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (url.includes("/events")) {
                  return new Response(JSON.stringify({ events: [], hasMore: false, activeTurnStartedAt: Date.now() - 1000 }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (url.includes("/rollover-chain")) {
                  return new Response(JSON.stringify({ chainId: "c1", rootSessionId: "sess_prof", rolloverCount: 0, generations: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                if (url.includes("/races")) {
                  return new Response(JSON.stringify({ races: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
                }
                return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
              };

              const session = {
                id: "sess_prof",
                botId: "bot_1",
                nodeId: "node_1",
                title: "Perf Test Session",
                provider: "codex",
                model: "gpt-5.4",
                effort: "high",
                generation: 1,
                status: "running",
                activeTurnStartedAt: Date.now() - 1500,
                turnCount: 1,
                totalInputTokens: 100,
                totalCachedTokens: 0,
                totalOutputTokens: 20,
                createdAt: Date.now() - 5000,
                updatedAt: Date.now() - 1000,
              };
              const bot = {
                id: "bot_1",
                slug: "perf-bot",
                name: "PerfBot",
                defaultNodeId: "node_1",
                defaultProvider: "codex",
                defaultModel: "gpt-5.4",
                defaultEffort: "high",
                permissionPolicy: "L1",
                homeDir: "/workspace",
                updatedAt: Date.now(),
              };
              const node = {
                id: "node_1",
                name: "local",
                platform: "linux",
                arch: "x64",
                status: "online",
                lastHeartbeat: Date.now(),
                capabilities: { acpProviders: ["codex"], osSandbox: "none", cow: "none", herdrCore: false, agentBrowser: false, chromiumAvailable: false },
              };
              const noop = () => {};
              const noopAsync = async () => {};

              window.__stageInnerRenders = 0;
              window.__chromeProfilerCommits = 0;
              window.__leafSubtreeCommits = 0;
              window.__liveStreamStore = liveStreamStore;

              const root = createRoot(document.getElementById("root"));
              root.render(
                React.createElement(
                  ConfirmProvider,
                  null,
                  React.createElement(
                    Profiler,
                    {
                      id: "conversation-stage-subtree",
                      onRender: () => { window.__leafSubtreeCommits += 1; },
                    },
                    React.createElement(ConversationStage, {
                      hubUrl: "http://127.0.0.1:8787",
                      theme: "dark",
                      session,
                      bot,
                      node,
                      project: null,
                      bots: [bot],
                      nodes: [node],
                      childSessions: [],
                      eventTick: 0,
                      lastEventSessionId: null,
                      reconnectTick: 0,
                      onOpenBot: noop,
                      onOpenSession: noop,
                      onRefresh: noop,
                      onOpenInspector: noop,
                      onCreateNewSessionForBot: noopAsync,
                    }),
                  ),
                ),
              );
              window.__harnessReady = true;
            `;
          },
        },
        reactPlugin(),
      ],
    });
    await viteServer.listen();
    cleanups.push(() => viteServer.close());
    // Pre-transform the virtual harness entry so Vite completes dependency pre-bundling
    // before Chromium fetches `/__profiler-harness.tsx` (prevents 504 Outdated Optimize Dep on CI).
    await viteServer.transformRequest("/__profiler-harness.tsx");
    const addr = viteServer.httpServer?.address();
    const port = typeof addr === "object" && addr ? addr.port : 5173;

    const page = await browser.newPage();
    cleanups.push(() => page.close());
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const badResponses: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && !res.url().endsWith("/favicon.ico")) {
        badResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${port}/__profiler-harness.html`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    try {
      await page.waitForFunction(
        () => (window as unknown as { __harnessReady?: boolean }).__harnessReady === true,
        null,
        { timeout: 60_000 },
      );
    } catch (err) {
      throw new Error(
        `Profiler harness did not become ready: ${err instanceof Error ? err.message : String(err)} | pageErrors=${JSON.stringify(pageErrors)} | consoleErrors=${JSON.stringify(consoleErrors)} | badResponses=${JSON.stringify(badResponses)}`,
      );
    }
    expect(pageErrors).toEqual([]);
    await page.waitForSelector('[data-testid="single-live-stopwatch"]', { timeout: 20_000 });
    // Wait for initial async effects (events/rollover fetch) to settle
    await page.waitForTimeout(300);

    const result = await page.evaluate(async () => {
      const w = window as unknown as {
        __stageInnerRenders: number;
        __chromeProfilerCommits: number;
        __leafSubtreeCommits: number;
        __leafRenders: number;
        __liveStreamStore: {
          appendTextBatch: (b: Record<string, string>) => void;
          appendThinkingBatch: (b: Record<string, string>) => void;
          setStreamRates: (r: Record<string, { active: boolean; tokensPerSec: number; ttftMs: number }>) => void;
        };
      };
      const mountCommits = w.__leafSubtreeCommits;
      // Reset counters right before pumping 60 streaming frames + 3 stopwatch intervals
      w.__stageInnerRenders = 0;
      w.__chromeProfilerCommits = 0;
      w.__leafSubtreeCommits = 0;
      w.__leafRenders = 0;

      for (let i = 0; i < 60; i++) {
        w.__liveStreamStore.appendTextBatch({ sess_prof: `frame_${i} ` });
        w.__liveStreamStore.appendThinkingBatch({ sess_prof: `step_${i} ` });
        w.__liveStreamStore.setStreamRates({
          sess_prof: { active: true, tokensPerSec: 30 + i, ttftMs: 110 },
        });
        // Spread frames across ~650ms so multiple 250ms stopwatch ticks fire too
        await new Promise((r) => setTimeout(r, 11));
      }
      await new Promise((r) => setTimeout(r, 80));

      const shellText =
        document.querySelector('[data-testid="assistant-turn-shell"]')?.textContent ?? "";
      const stopwatchText =
        document.querySelector('[data-testid="single-live-stopwatch"]')?.textContent ?? "";
      return {
        mountCommits,
        stageInnerRenders: w.__stageInnerRenders,
        chromeProfilerCommits: w.__chromeProfilerCommits,
        leafSubtreeCommits: w.__leafSubtreeCommits,
        leafRenders: w.__leafRenders,
        hasLastFrame: shellText.includes("frame_59"),
        stopwatchText,
      };
    });

    expect(result.hasLastFrame).toBe(true);
    expect(result.stopwatchText.length).toBeGreaterThan(0);
    // React Profiler actually fired on mount & during leaf streaming updates!
    expect(result.mountCommits).toBeGreaterThanOrEqual(1);
    expect(result.leafRenders).toBeGreaterThanOrEqual(10);
    expect(result.leafSubtreeCommits).toBeGreaterThanOrEqual(10);
    // 60 streaming frames + 250ms stopwatch ticks must cause <= 2 commits on ConversationStage chrome!
    expect(result.stageInnerRenders).toBeLessThanOrEqual(2);
    expect(result.chromeProfilerCommits).toBeLessThanOrEqual(2);
  }, 90_000);
});
