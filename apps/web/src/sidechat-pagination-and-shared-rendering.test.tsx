import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSessionEvents, type DurableEventRecord } from "./lib/api.js";
import type { ConversationTurn } from "./lib/chat-stream.js";
import {
  computePrependRestoredScrollTop,
  EMPTY_SESSION_EVENT_PAGE_STATE,
  getEarliestEventSeq,
  getLatestEventSeq,
  mergeHydratedDurableEvents,
  mergePrependedSessionPage,
  mergeSessionTailPage,
  shouldAutoLoadEarlierOnScroll,
  SIDECHAT_INITIAL_TURNS_LIMIT,
  SIDECHAT_MAX_EVENTS_PER_PAGE,
  SIDECHAT_PAGE_TURNS_LIMIT,
} from "./components/conversation/session-event-pagination.js";
import {
  resolveTurnRenderDiagnostics,
  TurnCancelledNotice,
  TurnEmptyDiagnosticCard,
  TurnErrorBanner,
  TurnPolicyInlineNotice,
  TurnPreservedPartialCard,
} from "./components/conversation/TurnDiagnosticsPrimitives.js";
import { SidechatTurnItem } from "./components/inspector/InspectorSidechatPane.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, "..");

function makeEvent(seq: number, turnIndex: number, kind: string, payload: Record<string, unknown> = {}, sessionId = "sc_1"): DurableEventRecord {
  return {
    seq,
    eventId: `ev_${sessionId}_${seq}`,
    sessionId,
    turnIndex,
    generation: 1,
    kind,
    payload,
    createdAt: 1_710_000_000_000 + seq * 100,
  };
}

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter((x): x is string => Boolean(x));
  return candidates.find((p) => existsSync(p));
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Shared Session Event Pagination & Merge Layer", () => {
  it("serializes turnsLimit, maxEvents, beforeSeq, and tail cleanly in fetchSessionEvents", async () => {
    const capturedUrls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      capturedUrls.push(String(input));
      return new Response(JSON.stringify({ events: [], hasMore: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await fetchSessionEvents("http://127.0.0.1:8787", "sc_alpha", {
      turnsLimit: SIDECHAT_INITIAL_TURNS_LIMIT,
      maxEvents: SIDECHAT_MAX_EVENTS_PER_PAGE,
    });
    await fetchSessionEvents("http://127.0.0.1:8787", "sc_alpha", {
      beforeSeq: 121,
      turnsLimit: SIDECHAT_PAGE_TURNS_LIMIT,
      maxEvents: SIDECHAT_MAX_EVENTS_PER_PAGE,
    });
    await fetchSessionEvents("http://127.0.0.1:8787", "sc_alpha", {
      tail: 300,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(capturedUrls[0]).toBe(
      `http://127.0.0.1:8787/api/v1/sessions/sc_alpha/events?turnsLimit=${SIDECHAT_INITIAL_TURNS_LIMIT}&maxEvents=${SIDECHAT_MAX_EVENTS_PER_PAGE}`,
    );
    expect(capturedUrls[1]).toBe(
      `http://127.0.0.1:8787/api/v1/sessions/sc_alpha/events?beforeSeq=121&turnsLimit=${SIDECHAT_PAGE_TURNS_LIMIT}&maxEvents=${SIDECHAT_MAX_EVENTS_PER_PAGE}`,
    );
    expect(capturedUrls[2]).toBe(
      "http://127.0.0.1:8787/api/v1/sessions/sc_alpha/events?tail=300",
    );
  });

  it("merges tail refreshes non-destructively without wiping older loaded pages or resetting hasMore=false", () => {
    const page2Events = [
      makeEvent(101, 4, "user_msg", { text: "Turn 4" }),
      makeEvent(102, 4, "assistant_final", { finalText: "Reply 4" }),
    ];
    const page1Events = [
      makeEvent(1, 1, "user_msg", { text: "Turn 1" }),
      makeEvent(2, 1, "assistant_final", { finalText: "Reply 1" }),
    ];

    // 1. Initial load returns Turn 4 with hasMore=true
    const initial = mergeSessionTailPage(EMPTY_SESSION_EVENT_PAGE_STATE, page2Events, true);
    expect(initial.state.events.map((e) => e.seq)).toEqual([101, 102]);
    expect(initial.state.hasMore).toBe(true);
    expect(initial.state.loadedEarlier).toBe(false);

    // 2. User paginates upward to Turn 1 (reaches beginning -> hasMore=false)
    const prepended = mergePrependedSessionPage(initial.state, page1Events, false);
    expect(prepended.state.events.map((e) => e.seq)).toEqual([1, 2, 101, 102]);
    expect(prepended.state.hasMore).toBe(false);
    expect(prepended.state.loadedEarlier).toBe(true);
    expect(prepended.addedCount).toBe(2);
    expect(prepended.earliestSeqChanged).toBe(true);

    // 3. Live WS event triggers tail refresh returning only recent turns [101..104] with server hasMore=true
    const liveTailRefresh = [
      ...page2Events,
      makeEvent(103, 5, "user_msg", { text: "Turn 5" }),
      makeEvent(104, 5, "tool_call", { name: "read_file", callId: "c1" }),
    ];
    const refreshed = mergeSessionTailPage(prepended.state, liveTailRefresh, true);
    expect(refreshed.resetLoadedEarlier).toBe(false);
    expect(refreshed.state.events.map((e) => e.seq)).toEqual([1, 2, 101, 102, 103, 104]);
    expect(refreshed.state.loadedEarlier).toBe(true);
    // Crucial: must NOT flip hasMore back to true because Turn 1 is already loaded!
    expect(refreshed.state.hasMore).toBe(false);

    // 4. Rollback event resets loadedEarlier cleanly and adopts server's hasMore
    const afterRollback = [
      makeEvent(105, 4, "rollback", { targetTurnIndex: 3 }),
      makeEvent(106, 4, "user_msg", { text: "Retried Turn 4" }),
    ];
    const rolled = mergeSessionTailPage(refreshed.state, afterRollback, true);
    expect(rolled.resetLoadedEarlier).toBe(true);
    expect(rolled.state.events.map((e) => e.seq)).toEqual([105, 106]);
    expect(rolled.state.loadedEarlier).toBe(false);
    expect(rolled.state.hasMore).toBe(true);
  });

  it("sets hasMore=false on empty prepend or stagnant earliestSeq and computes seq helpers accurately", () => {
    const base = {
      events: [makeEvent(10, 2, "user_msg", { text: "Turn 2" })],
      hasMore: true,
      loadedEarlier: false,
    };
    const emptyPrepend = mergePrependedSessionPage(base, [], true);
    expect(emptyPrepend.state.hasMore).toBe(false);
    expect(emptyPrepend.addedCount).toBe(0);

    const stagnantPrepend = mergePrependedSessionPage(
      base,
      [makeEvent(10, 2, "user_msg", { text: "Turn 2" })],
      true,
    );
    expect(stagnantPrepend.earliestSeqChanged).toBe(false);
    expect(stagnantPrepend.state.hasMore).toBe(false);

    expect(getEarliestEventSeq(base.events)).toBe(10);
    expect(getLatestEventSeq(base.events)).toBe(10);

    const mergedLive = mergeHydratedDurableEvents(
      base.events,
      [
        makeEvent(9, 1, "assistant_final", { finalText: "stale" }),
        makeEvent(11, 2, "assistant_final", { finalText: "fresh" }),
        makeEvent(12, 2, "assistant_final", { finalText: "other session" }, "sc_other"),
      ],
      "sc_1",
    );
    expect(mergedLive.map((e) => e.seq)).toEqual([10, 11]);
  });

  it("guards auto-load-earlier scroll triggers and preserves scroll anchor on prepend", () => {
    // Rejects initial mount at scrollTop=0 before user has scrolled away or gestured upward
    expect(
      shouldAutoLoadEarlierOnScroll({
        canScroll: true,
        scrollTop: 0,
        prevScrollTop: 0,
        hasScrolledAwayFromTop: false,
        hasRecentUpwardUserIntent: false,
        hasMore: true,
        loadingInitial: false,
        loadingEarlier: false,
        isProgrammaticGuardActive: false,
        nowMs: 2000,
        lastAutoLoadAtMs: 0,
      }),
    ).toBe(false);

    // Triggers cleanly when user scrolled up near top after having scrolled away
    expect(
      shouldAutoLoadEarlierOnScroll({
        canScroll: true,
        scrollTop: 40,
        prevScrollTop: 180,
        hasScrolledAwayFromTop: true,
        hasMore: true,
        loadingInitial: false,
        loadingEarlier: false,
        isProgrammaticGuardActive: false,
        nowMs: 2000,
        lastAutoLoadAtMs: 1000,
      }),
    ).toBe(true);

    // Respects cooldown window
    expect(
      shouldAutoLoadEarlierOnScroll({
        canScroll: true,
        scrollTop: 20,
        prevScrollTop: 80,
        hasScrolledAwayFromTop: true,
        hasMore: true,
        loadingInitial: false,
        loadingEarlier: false,
        isProgrammaticGuardActive: false,
        nowMs: 1400,
        lastAutoLoadAtMs: 1000,
      }),
    ).toBe(false);

    // Rejects downward scroll
    expect(
      shouldAutoLoadEarlierOnScroll({
        canScroll: true,
        scrollTop: 60,
        prevScrollTop: 10,
        hasScrolledAwayFromTop: true,
        hasRecentUpwardUserIntent: false,
        hasMore: true,
        loadingInitial: false,
        loadingEarlier: false,
        isProgrammaticGuardActive: false,
        nowMs: 3000,
        lastAutoLoadAtMs: 0,
      }),
    ).toBe(false);

    // Prepend scroll restoration preserves reading viewport without snapping to bottom
    expect(
      computePrependRestoredScrollTop({
        prevScrollHeight: 800,
        prevScrollTop: 45,
        nextScrollHeight: 1600,
        stickToBottom: false,
        isRunning: true,
        userLockedReading: true,
        userAtBottom: false,
      }),
    ).toBe(845);
  });
});

describe("Shared Turn Diagnostics & SidechatTurnItem Rendering Parity", () => {
  it("shares diagnostic classification and primitives between ConversationTurnBlock and SidechatTurnItem", () => {
    const turnBlockSrc = readFileSync(
      join(WEB_ROOT, "src/components/conversation/TurnBlock.tsx"),
      "utf8",
    );
    const sidechatSrc = readFileSync(
      join(WEB_ROOT, "src/components/inspector/InspectorSidechatPane.tsx"),
      "utf8",
    );
    const diagnosticsSrc = readFileSync(
      join(WEB_ROOT, "src/components/conversation/TurnDiagnosticsPrimitives.tsx"),
      "utf8",
    );
    const sidechatCss = readFileSync(
      join(WEB_ROOT, "src/styles/sidechat-v2.css"),
      "utf8",
    );
    const iosSidechatSrc = readFileSync(
      resolve(WEB_ROOT, "../ios/NousApp/Views/SideChatSheetView.swift"),
      "utf8",
    );

    // Both surfaces import and use the shared primitives + ToolTimelineGroup + TurnUserMessageBlock
    for (const symbol of [
      "resolveTurnRenderDiagnostics",
      "TurnEmptyDiagnosticCard",
      "TurnPolicyInlineNotice",
      "TurnPreservedPartialCard",
      "TurnErrorBanner",
      "TurnCancelledNotice",
      "ToolTimelineGroup",
      "TurnUserMessageBlock",
    ]) {
      expect(turnBlockSrc).toContain(symbol);
      expect(sidechatSrc).toContain(symbol);
    }

    // Zero dual-DOM forks or TurnCompactToolList in TurnDiagnosticsPrimitives
    expect(diagnosticsSrc).not.toContain("TurnCompactToolList");
    expect(diagnosticsSrc).not.toContain('variant === "compact"');
    expect(diagnosticsSrc).not.toContain('variant: "standard" | "compact"');

    // Zero duplicate message/tool/diagnostic/error CSS in sidechat-v2.css
    for (const deadSelector of [
      ".sidechat-msg-user-bubble",
      ".sidechat-msg-assistant",
      ".sidechat-tool-pill",
      ".sidechat-tool-list",
      ".sidechat-diagnostic-card",
      ".sidechat-policy-inline-notice",
      ".sidechat-partial-output-box",
      ".sidechat-error-box",
      ".sidechat-thinking-box",
    ]) {
      expect(sidechatCss).not.toContain(deadSelector);
    }

    // iOS SideChat parity: uses shared PrecomputedUserRowData.build (parses SystemTurnEnvelope) & shared cancelled pill
    expect(iosSidechatSrc).not.toContain("systemEnvelope: nil");
    expect(iosSidechatSrc).toContain("PrecomputedUserRowData.build(");
    expect(iosSidechatSrc).toContain("ConversationCancelledRowView(");

    // SideChat no longer hardcodes ?tail=120 and fixes missing `active` dep on WS effect
    expect(sidechatSrc).not.toContain("?tail=120");
    expect(sidechatSrc).toContain("SIDECHAT_INITIAL_TURNS_LIMIT");
    expect(sidechatSrc).toContain("mergeSessionTailPage");
    expect(sidechatSrc).toContain("mergePrependedSessionPage");
    expect(sidechatSrc).toContain("[active, parentSessionId, sidechats, loadSidechats, loadEventsForSidechat]");

    // Verify shared primitives render unified markup with expected testids
    const mockTurn = {
      turnIndex: 7,
      userEvent: { eventId: "u7", text: "Check logs", permissionLevel: "L0", artifacts: [], createdAt: 1 },
      thinkingText: "Analyzing trace lines...",
      tools: [
        {
          id: "t_7_1",
          callId: "call_read_1",
          name: "read_file",
          label: "read_file",
          detail: "src/app.ts",
          category: "read",
          status: "done",
        },
      ],
      assistantFinal: {
        eventId: "a7",
        seq: 14,
        finalText: "Found root cause.",
        artifacts: [
          {
            artifactId: "art_7",
            filename: "report.txt",
            mime: "text/plain",
            byteSize: 128,
            sha256: "abc",
            downloadUrl: "/api/v1/artifacts/art_7?token=t",
          },
        ],
        policyRejections: [{ reason: "l0_write_denied", toolName: "write_file", summary: "a.txt" }],
        createdAt: 2,
      },
      childReports: [],
      steers: [],
      failovers: [],
      acpExtensions: [],
      approvals: [],
      takeovers: [],
      decisions: [],
      delegations: [],
    } as unknown as ConversationTurn;

    const diag = resolveTurnRenderDiagnostics(mockTurn, {
      isStreaming: false,
      hasSettledFinalText: true,
    });
    expect(diag.hasL0Denial).toBe(true);
    expect(diag.isEmptySettledFinal).toBe(false);
    expect(diag.hasSettledFinalArtifacts).toBe(true);

    const standardDiagHtml = renderToStaticMarkup(
      createElement(TurnEmptyDiagnosticCard, {
        kind: "policy_rejection",
        policyRejections: diag.policyRejections,
        testId: "empty-turn-diagnostic-card",
        policyItemTestId: "empty-turn-policy-rejection-item",
      }),
    );
    expect(standardDiagHtml).toContain('data-testid="empty-turn-diagnostic-card"');
    expect(standardDiagHtml).toContain('data-testid="empty-turn-policy-rejection-item"');
    expect(standardDiagHtml).toContain("nous-turn-diagnostic-card");

    const compactTurnHtml = renderToStaticMarkup(
      createElement(SidechatTurnItem, {
        turn: mockTurn,
        hubUrl: "http://127.0.0.1:8787",
        theme: "dark",
      }),
    );
    expect(compactTurnHtml).toContain('data-turn-index="7"');
    expect(compactTurnHtml).toContain('data-testid="user-message-bubble"');
    expect(compactTurnHtml).toContain('data-testid="thinking-block"');
    expect(compactTurnHtml).toContain('data-expanded="false"');
    expect(compactTurnHtml).toContain('data-testid="tool-timeline-group"');
    expect(compactTurnHtml).toContain("读取 1 个文件");
    expect(compactTurnHtml).toContain('data-testid="sidechat-policy-inline-notice"');
    expect(compactTurnHtml).toContain("nous-turn-policy-inline-notice");
    expect(compactTurnHtml).toContain("nous-assistant-body");
    expect(compactTurnHtml).toContain("Found root cause.");
    expect(compactTurnHtml).toContain("report.txt");

    // Verify unified primitives for partial text, error, cancelled, and inline notice
    const partialHtml = renderToStaticMarkup(
      createElement(TurnPreservedPartialCard, {
        partialText: "Halfway answer",
        eventId: "p1",
        theme: "light",
        testId: "turn-error-partial-text",
        badgeTestId: "turn-error-partial-badge",
        copyBtnTestId: "copy-partial-text-btn",
        copied: false,
        onCopy: () => undefined,
      }),
    );
    expect(partialHtml).toContain('data-testid="turn-error-partial-text"');
    expect(partialHtml).toContain('data-testid="turn-error-partial-badge"');
    expect(partialHtml).toContain("nous-turn-partial-card");

    const errHtml = renderToStaticMarkup(
      createElement(TurnErrorBanner, {
        code: "ERR_TEST",
        message: "Timed out",
        testId: "turn-error-banner",
      }),
    );
    expect(errHtml).toContain("ERR_TEST");
    expect(errHtml).toContain("Timed out");
    expect(errHtml).toContain("nous-turn-error-banner");

    const cancelHtml = renderToStaticMarkup(
      createElement(TurnCancelledNotice, {
        testId: "sidechat-cancelled-card",
      }),
    );
    expect(cancelHtml).toContain('data-testid="sidechat-cancelled-card"');
    expect(cancelHtml).toContain("nous-turn-cancelled-notice");

    const inlineHtml = renderToStaticMarkup(
      createElement(TurnPolicyInlineNotice, {
        policyRejections: diag.policyRejections,
      }),
    );
    expect(inlineHtml).toContain('data-testid="turn-policy-inline-notice"');
    expect(inlineHtml).toContain("nous-turn-policy-inline-notice");
  });
});

describe("InspectorSidechatPane Runtime Pagination, Scroll Anchor & WS Refresh Isolation", () => {
  it("loads >120-event SideChat via turnsLimit, paginates upward via button & scroll-top with preserved scroll anchor, and survives WS refresh without losing Turn 1", async (ctx) => {
    const { chromium } = await import("playwright-core");
    const executablePath = findChromiumExecutable();

    const cacheDir = mkdtempSync(join(tmpdir(), "nous-vite-sidechat-pg-"));
    cleanups.push(() => {
      try {
        rmSync(cacheDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    });

    const { createServer: createViteServer } = await import("vite");

    // Launch headless Chromium and Vite dev server in parallel.
    // Use Vite's native esbuild JSX transform instead of @vitejs/plugin-react (Babel + Fast Refresh):
    // when `cacheDir` lives in os.tmpdir() outside `node_modules/`, Babel parses every >500KB
    // pre-bundled dep in `<cacheDir>/deps/` and burns ~35-45s on 2-core CI runners.
    // Disabling chokidar file watching (`watch: null`) and keeping single-pass dep optimization
    // eliminates mid-load browser reloads and keeps total runtime well under 10s even under load.
    const launchBrowser = async () => {
      try {
        return await chromium.launch({
          headless: true,
          ...(executablePath ? { executablePath } : {}),
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        });
      } catch (err) {
        console.warn("[sidechat pagination runtime test] Chromium unavailable, skipping:", err);
        return null;
      }
    };

    const [browser, viteServer] = await Promise.all([
      launchBrowser(),
      createViteServer({
        root: WEB_ROOT,
        mode: "development",
        configFile: false,
        cacheDir,
        define: { "process.env.NODE_ENV": '"development"' },
        esbuild: {
          jsx: "automatic",
          jsxDev: false,
          sourcemap: false,
        },
        optimizeDeps: {
          // Scope dep scan strictly to InspectorSidechatPane instead of crawling root index.html
          // (which otherwise pulls CodeMirror, @git-diff-view, and all cockpit views on every run),
          // and skip unused dynamic `mermaid` + multi-MB dev sourcemaps.
          entries: ["src/components/inspector/InspectorSidechatPane.tsx"],
          exclude: ["mermaid"],
          holdUntilCrawlEnd: true,
          esbuildOptions: {
            define: { "process.env.NODE_ENV": '"development"' },
            sourcemap: false,
          },
        },
        server: { port: 0, host: "127.0.0.1", strictPort: false, watch: null },
        logLevel: "error",
        plugins: [
        {
          name: "nous-sidechat-pagination-harness",
          enforce: "pre" as const,
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url === "/__sidechat-pg.html") {
                try {
                  const rawHtml = `<!doctype html><html><body style="margin:0;height:100vh;display:flex;"><div id="root" style="width:380px;height:420px;display:flex;flex-direction:column;"></div><script type="module" src="/__sidechat-pg.tsx"></script></body></html>`;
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
            if (id === "/__sidechat-pg.tsx") return "\0__sidechat-pg.tsx";
            return null;
          },
          load(id) {
            if (id !== "\0__sidechat-pg.tsx") return null;
            return `
              import React from "react";
              import { createRoot } from "react-dom/client";
              import { InspectorSidechatPane } from "/src/components/inspector/InspectorSidechatPane.tsx";
              import { dispatchSidechatWsEvent } from "/src/components/inspector/sidechat-helpers.ts";

              // Build 18 tool-heavy turns for sc_long (each turn has 10 events -> 180 events total > 120)
              const allEventsScLong = [];
              let seq = 1;
              for (let turn = 1; turn <= 18; turn++) {
                allEventsScLong.push({
                  seq: seq++,
                  eventId: "ev_u_" + turn,
                  sessionId: "sc_long",
                  turnIndex: turn,
                  generation: 1,
                  kind: "user_msg",
                  payload: { text: "Sidechat Question Turn " + turn },
                  createdAt: 1710000000000 + seq * 100,
                });
                for (let k = 1; k <= 4; k++) {
                  allEventsScLong.push({
                    seq: seq++,
                    eventId: "ev_tc_" + turn + "_" + k,
                    sessionId: "sc_long",
                    turnIndex: turn,
                    generation: 1,
                    kind: "tool_call",
                    payload: { callId: "c_" + turn + "_" + k, name: "read_file", input: { path: "file_" + k + ".ts" } },
                    createdAt: 1710000000000 + seq * 100,
                  });
                  allEventsScLong.push({
                    seq: seq++,
                    eventId: "ev_tr_" + turn + "_" + k,
                    sessionId: "sc_long",
                    turnIndex: turn,
                    generation: 1,
                    kind: "tool_result",
                    payload: { callId: "c_" + turn + "_" + k, name: "read_file", output: "ok" },
                    createdAt: 1710000000000 + seq * 100,
                  });
                }
                allEventsScLong.push({
                  seq: seq++,
                  eventId: "ev_a_" + turn,
                  sessionId: "sc_long",
                  turnIndex: turn,
                  generation: 1,
                  kind: "assistant_final",
                  payload: { finalText: "Detailed Sidechat Answer for Turn " + turn + " — line one\\n\\nParagraph two for realistic scroll height." },
                  createdAt: 1710000000000 + seq * 100,
                });
              }

              const allEventsScShort = [
                {
                  seq: 1,
                  eventId: "ev_short_u1",
                  sessionId: "sc_short",
                  turnIndex: 1,
                  generation: 1,
                  kind: "user_msg",
                  payload: { text: "Short Tab Question" },
                  createdAt: 1710000000100,
                },
                {
                  seq: 2,
                  eventId: "ev_short_a1",
                  sessionId: "sc_short",
                  turnIndex: 1,
                  generation: 1,
                  kind: "assistant_final",
                  payload: { finalText: "Short Tab Answer" },
                  createdAt: 1710000000200,
                },
              ];

              window.__eventRequests = [];
              window.__pushNewLiveEvent = () => {
                allEventsScLong.push({
                  seq: seq++,
                  eventId: "ev_u_19",
                  sessionId: "sc_long",
                  turnIndex: 19,
                  generation: 1,
                  kind: "user_msg",
                  payload: { text: "Sidechat Question Turn 19" },
                  createdAt: Date.now(),
                });
                allEventsScLong.push({
                  seq: seq++,
                  eventId: "ev_a_19",
                  sessionId: "sc_long",
                  turnIndex: 19,
                  generation: 1,
                  kind: "assistant_final",
                  payload: { finalText: "Live Reply Turn 19" },
                  createdAt: Date.now(),
                });
                dispatchSidechatWsEvent({ kind: "assistant_final", sessionId: "sc_long" });
              };

              window.fetch = async (input) => {
                const urlStr = String(input);
                const parsed = new URL(urlStr, "http://127.0.0.1:8787");
                if (parsed.pathname.endsWith("/sidechats")) {
                  return new Response(JSON.stringify({
                    sidechats: [
                      {
                        id: "sc_long",
                        parentSessionId: "sess_parent",
                        botId: "bot_1",
                        nodeId: "node_1",
                        title: "Long Sidechat",
                        provider: "codex-acp",
                        model: "gpt-5.4",
                        effort: "medium",
                        canRun: false,
                        closed: false,
                        status: "idle",
                        turnCount: 18,
                        createdAt: 1710000000000,
                        updatedAt: 1710000090000,
                      },
                      {
                        id: "sc_short",
                        parentSessionId: "sess_parent",
                        botId: "bot_1",
                        nodeId: "node_1",
                        title: "Short Sidechat",
                        provider: "codex-acp",
                        model: "gpt-5.4",
                        effort: "medium",
                        canRun: false,
                        closed: false,
                        status: "idle",
                        turnCount: 1,
                        createdAt: 1710000000000,
                        updatedAt: 1710000080000,
                      },
                    ],
                  }), { status: 200, headers: { "Content-Type": "application/json" } });
                }

                if (parsed.pathname.includes("/events")) {
                  window.__eventRequests.push(parsed.pathname + parsed.search);
                  const isShort = parsed.pathname.includes("sc_short");
                  const source = isShort ? allEventsScShort : allEventsScLong;
                  const beforeSeq = parsed.searchParams.get("beforeSeq") ? Number(parsed.searchParams.get("beforeSeq")) : null;
                  const turnsLimit = parsed.searchParams.get("turnsLimit") ? Number(parsed.searchParams.get("turnsLimit")) : 12;

                  const filtered = beforeSeq !== null ? source.filter((e) => e.seq < beforeSeq) : source;
                  const distinctTurns = [...new Set(filtered.map((e) => e.turnIndex))].sort((a, b) => b - a);
                  const pickedTurns = new Set(distinctTurns.slice(0, turnsLimit));
                  const pageEvents = filtered.filter((e) => pickedTurns.has(e.turnIndex));
                  const earliestSeq = pageEvents.length > 0 ? pageEvents[0].seq : null;
                  const hasMore = earliestSeq !== null && source.some((e) => e.seq < earliestSeq);
                  return new Response(JSON.stringify({ events: pageEvents, hasMore }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                  });
                }

                return new Response(JSON.stringify({ providers: [], templates: [] }), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                });
              };

              const root = createRoot(document.getElementById("root"));
              root.render(
                React.createElement(InspectorSidechatPane, {
                  active: true,
                  hubUrl: "http://127.0.0.1:8787",
                  theme: "light",
                  session: {
                    id: "sess_parent",
                    botId: "bot_1",
                    nodeId: "node_1",
                    provider: "codex-acp",
                    model: "gpt-5.4",
                    effort: "medium",
                    generation: 1,
                    status: "idle",
                    turnCount: 3,
                    totalInputTokens: 100,
                    totalCachedTokens: 0,
                    totalOutputTokens: 50,
                    createdAt: 1710000000000,
                    updatedAt: 1710000090000,
                  },
                  bot: {
                    id: "bot_1",
                    name: "Builder",
                    defaultNodeId: "node_1",
                    defaultProvider: "codex-acp",
                    defaultModel: "gpt-5.4",
                    defaultEffort: "medium",
                    permissionPolicy: "L1",
                    homeDir: "/workspace",
                  },
                  node: {
                    id: "node_1",
                    name: "local",
                    platform: "linux",
                    arch: "x64",
                    status: "online",
                    lastHeartbeat: Date.now(),
                    capabilities: { acpProviders: ["codex-acp"], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
                  },
                  bots: [],
                }),
              );
            `;
          },
        },
      ],
      }),
    ]);
    cleanups.push(() => viteServer.close());
    if (!browser) {
      ctx.skip();
      return;
    }
    cleanups.push(() => browser.close());
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const page = await browser.newPage({ viewport: { width: 420, height: 500 } });
    await page.goto(`http://127.0.0.1:${port}/__sidechat-pg.html`, { waitUntil: "domcontentloaded" });

    // 1. Wait for initial turn-aligned load (Turns 7..18 -> 12 complete turns, no mid-turn slicing)
    await page.waitForSelector('[data-turn-index="18"]', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="sidechat-load-earlier-btn"]', { timeout: 10_000 });

    // Verify SideChat renders unified ToolTimelineGroup (with human summary & expandable steps) and zero horizontal overflow at 380px
    const turn18ToolToggle = page.locator('[data-turn-index="18"] [data-testid="sidechat-tool-pill-18"]');
    expect(await turn18ToolToggle.count()).toBe(1);
    expect(await turn18ToolToggle.textContent()).toContain("读取 4 个文件");
    await turn18ToolToggle.click();
    await page.waitForSelector('[data-turn-index="18"] [data-testid="tool-step-c_18_1"]', { timeout: 5_000 });
    const overflowDelta = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidechat-stream"]') as HTMLElement;
      return el.scrollWidth - el.clientWidth;
    });
    expect(overflowDelta).toBeLessThanOrEqual(1);
    await turn18ToolToggle.click();

    const initialRequests = await page.evaluate(() => (window as unknown as { __eventRequests: string[] }).__eventRequests);
    expect(initialRequests[0]).toContain("turnsLimit=12");
    expect(initialRequests[0]).toContain("maxEvents=600");
    expect(initialRequests[0]).not.toContain("tail=120");

    // Turn 7 should be complete (has its user question), Turn 1 not loaded yet
    expect(await page.locator('[data-turn-index="7"]').textContent()).toContain("Sidechat Question Turn 7");
    expect(await page.locator('[data-turn-index="1"]').count()).toBe(0);

    // 2. Scroll to top (after initial programmatic guard settles) and click "加载更早消息"
    // Verify scroll anchor is preserved (scrollTop increases by prepended height, NOT 0 or bottom)
    await page.waitForTimeout(350);
    const beforePrepend = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidechat-stream"]') as HTMLElement;
      el.scrollTop = 100;
      el.dispatchEvent(new Event("scroll"));
      return { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    });
    expect(beforePrepend.scrollTop).toBe(100);

    // Click top load-earlier button via DOM click (avoids Playwright scrollIntoView changing scrollTop before capture)
    await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="sidechat-load-earlier-btn"]') as HTMLButtonElement;
      btn.click();
    });
    await page.waitForSelector('[data-turn-index="1"]', { timeout: 10_000 });

    const afterPrepend = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidechat-stream"]') as HTMLElement;
      return {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      };
    });
    const heightDelta = afterPrepend.scrollHeight - beforePrepend.scrollHeight;
    expect(heightDelta).toBeGreaterThan(100);
    // Scroll anchor preserved within 40px (load-earlier button swaps with start-cap)
    expect(Math.abs(afterPrepend.scrollTop - (beforePrepend.scrollTop + heightDelta))).toBeLessThan(40);
    // And definitely did NOT jump back to bottom!
    expect(afterPrepend.scrollHeight - afterPrepend.scrollTop - afterPrepend.clientHeight).toBeGreaterThan(150);
    // Load earlier button gone, beginning cap shown
    expect(await page.locator('[data-testid="sidechat-load-earlier-btn"]').count()).toBe(0);
    expect(await page.locator('[data-testid="sidechat-history-start-cap"]').count()).toBe(1);

    // Verify beforeSeq query was issued
    const requestsAfterPaginate = await page.evaluate(() => (window as unknown as { __eventRequests: string[] }).__eventRequests);
    expect(requestsAfterPaginate.some((u) => u.includes("beforeSeq=") && u.includes("turnsLimit=12"))).toBe(true);

    // 3. Trigger a live WS event (Turn 19 arrives) -> Turn 1 MUST survive AND load-earlier button MUST stay hidden!
    await page.evaluate(() => (window as unknown as { __pushNewLiveEvent: () => void }).__pushNewLiveEvent());
    await page.waitForSelector('[data-turn-index="19"]', { timeout: 10_000 });

    expect(await page.locator('[data-turn-index="1"]').count()).toBe(1);
    expect(await page.locator('[data-turn-index="1"]').textContent()).toContain("Sidechat Question Turn 1");
    expect(await page.locator('[data-testid="sidechat-load-earlier-btn"]').count()).toBe(0);

    // 4. Switch to Short Sidechat tab and back -> per-tab state remains isolated and clean
    await page.click('[data-testid="sidechat-tab-sc_short"]');
    await page.waitForSelector('[data-turn-index="1"]', { timeout: 10_000 });
    expect(await page.locator('[data-testid="sidechat-stream"]').textContent()).toContain("Short Tab Answer");
    expect(await page.locator('[data-testid="sidechat-load-earlier-btn"]').count()).toBe(0);

    await page.click('[data-testid="sidechat-tab-sc_long"]');
    await page.waitForSelector('[data-turn-index="19"]', { timeout: 10_000 });
    expect(await page.locator('[data-turn-index="1"]').textContent()).toContain("Sidechat Question Turn 1");
  }, 45_000);
});
