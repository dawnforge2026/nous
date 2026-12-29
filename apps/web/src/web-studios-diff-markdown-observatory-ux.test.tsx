import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  ObservatoryOverview,
  TaskTraceBot,
  TaskTraceResponse,
  TaskTraceSession,
  TokenQuadrant,
} from "./lib/api.js";
import type { UnifiedDiffFile } from "./lib/chat-stream.js";
import {
  diffReviewStorageKey,
  loadDiffReviewComments,
  saveDiffReviewComments,
  type DiffReviewComment,
} from "./lib/diff-review.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  computeDefaultExpandedFileKeys,
  computeStableDiffFileKeys,
  removeDiffReviewCommentIdsFromStorage,
} from "./components/DiffViewerPanel.js";
import {
  classifyFallbackMarkdownHref,
  MarkdownRenderer,
  serializeTableToCsv,
} from "./components/MarkdownRenderer.js";
import {
  computeClampedEdgePopoverPosition,
  computeCollaborationGraphLayout,
  TaskCollaborationGraph,
} from "./components/TaskCollaborationGraph.js";
import {
  computeDelegationFlowAttribution,
  computeTokenSankeyLayout,
  safeNonNegFinite as sankeySafeNonNegFinite,
  TokenFinOpsSankey,
} from "./components/TokenFinOpsSankey.js";
import { shouldSyncBotConfigForm } from "./views/BotHubView.js";
import {
  buildObservatoryUsageCsv,
  escapeCsvField,
  ObservatoryView,
  safeNonNegFinite as obsSafeNonNegFinite,
  validateBudgetUsdInputs,
} from "./views/ObservatoryView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(...segments: string[]): string {
  return readFileSync(join(SRC_ROOT, ...segments), "utf8");
}

function makeDiffFile(fileName: string, additions = 5, deletions = 2): UnifiedDiffFile {
  return {
    fileName,
    fileLang: "typescript",
    additions,
    deletions,
    lineCount: additions + deletions,
    hunks: ["@@ -1,2 +1,5 @@"],
  };
}

function makeReviewComment(id: string, sessionId: string, body: string): DiffReviewComment {
  return {
    id,
    sessionId,
    filePath: "src/app.ts",
    fileLang: "typescript",
    side: "new",
    startLine: 10,
    endLine: 12,
    codeSnippet: "const x = 1;",
    body,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeQuadrant(overrides?: Partial<TokenQuadrant>): TokenQuadrant {
  return {
    grossInput: 10_000,
    cachedInput: 6_000,
    uncachedInput: 4_000,
    output: 1_200,
    weightedCostUnits: 9_400,
    ...overrides,
  };
}

function makeTraceSession(
  overrides: Partial<TaskTraceSession> & { sessionId: string; botId: string; rootSessionId: string },
): TaskTraceSession {
  return {
    nodeId: "node_1",
    parentSessionId: null,
    logicalLaneId: overrides.sessionId,
    edgeKind: "root",
    generationIndex: 1,
    title: "Test Session",
    status: "completed",
    provider: "claude",
    model: "claude-sonnet-4-5",
    turnCount: 1,
    stepCount: 2,
    peakContextTokens: 8_000,
    contextWindowTokens: 200_000,
    rolledOverTo: null,
    tokens: makeQuadrant(),
    llmMs: 1_000,
    toolMs: 200,
    approvalWaitMs: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function makeTraceBot(
  overrides: Partial<TaskTraceBot> & { botId: string; name: string; sessions: TaskTraceSession[] },
): TaskTraceBot {
  return {
    nodeId: "node_1",
    nodeName: "Linux",
    status: "completed",
    sessionCount: overrides.sessions.length,
    rolloverCount: 0,
    stepCount: 2,
    llmMs: 1_000,
    toolMs: 200,
    approvalWaitMs: 0,
    peakContextTokens: 8_000,
    contextWindowTokens: 200_000,
    tokens: makeQuadrant(),
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PR-25: Web Studios, DiffViewer, MarkdownRenderer, Observatory & Trace Graph fixes", () => {
  // -------------------------------------------------------------------------
  // Fix 1 & Fix 9: BotHubView dirty preservation & cross-bot state isolation
  // -------------------------------------------------------------------------
  describe("[Fix 1 & 9] BotHubView & BotMcpServersCard state-machine guards", () => {
    it("shouldSyncBotConfigForm preserves unsaved edits on background refresh, but syncs on clean, save, or bot switch", () => {
      // Background refresh on same bot while user has unsaved edits -> DO NOT wipe
      expect(
        shouldSyncBotConfigForm({
          syncedBotId: "bot_1",
          nextBotId: "bot_1",
          isConfigDirty: true,
          justSaved: false,
        }),
      ).toBe(false);

      // Clean form on same bot -> sync incoming server changes
      expect(
        shouldSyncBotConfigForm({
          syncedBotId: "bot_1",
          nextBotId: "bot_1",
          isConfigDirty: false,
          justSaved: false,
        }),
      ).toBe(true);

      // Immediately after explicit save -> sync server normalized response
      expect(
        shouldSyncBotConfigForm({
          syncedBotId: "bot_1",
          nextBotId: "bot_1",
          isConfigDirty: true,
          justSaved: true,
        }),
      ).toBe(true);

      // Switching to another bot -> always reset form
      expect(
        shouldSyncBotConfigForm({
          syncedBotId: "bot_1",
          nextBotId: "bot_2",
          isConfigDirty: true,
          justSaved: false,
        }),
      ).toBe(true);
    });

    it("wires CenterStage key={activeBot.id}, BotMcpServersCard key={bot.id}, Abort/seq fencing, and per-chain session locks", () => {
      const centerStageSrc = readSrc("components", "layout", "CenterStage.tsx");
      expect(centerStageSrc).toMatch(/<BotHubView[\s\S]{0,120}key=\{activeBot\.id\}/);

      const botHubSrc = readSrc("views", "BotHubView.tsx");
      expect(botHubSrc).toContain("syncedBotIdRef");
      expect(botHubSrc).toContain("justSavedRef");
      expect(botHubSrc).toContain("shouldSyncBotConfigForm");
      expect(botHubSrc).toContain("<BotMcpServersCard key={bot.id}");
      expect(botHubSrc).toContain("providerHealthAbortRef");
      expect(botHubSrc).toContain("providerHealthSeqRef");
      expect(botHubSrc).toContain("promptContextAbortRef");
      expect(botHubSrc).toContain("promptContextSeqRef");
      expect(botHubSrc).toContain("busySessionChainIds");
      expect(botHubSrc).toContain("runWithSessionChainLock");

      const mcpCardSrc = readSrc("components", "BotMcpServersCard.tsx");
      expect(mcpCardSrc).toContain("activeBotIdRef");
      expect(mcpCardSrc).toContain("if (activeBotIdRef.current !== capturedBotId) return;");
    });
  });

  // -------------------------------------------------------------------------
  // Fix 2 & Fix 5: DiffViewerPanel async fence & stable per-file keys
  // -------------------------------------------------------------------------
  describe("[Fix 2 & 5] DiffViewerPanel review fence & stable file keys", () => {
    it("removeDiffReviewCommentIdsFromStorage preserves mid-flight added comments and other sessions", () => {
      const memStorage = createMemoryStorage();
      vi.stubGlobal("window", { sessionStorage: memStorage });

      const hub = "http://127.0.0.1:4190";
      const c1 = makeReviewComment("c1", "sess_a", "Check null guard");
      const c2 = makeReviewComment("c2", "sess_a", "Rename var");
      const c3 = makeReviewComment("c3", "sess_a", "Added mid-flight");
      const b1 = makeReviewComment("b1", "sess_b", "Session B draft");

      // Session A initially had c1 & c2; user adds c3 while send is in-flight; Session B has b1
      saveDiffReviewComments(hub, "sess_a", [c1, c2, c3]);
      saveDiffReviewComments(hub, "sess_b", [b1]);

      const sentIds = new Set(["c1", "c2"]);
      const remainingA = removeDiffReviewCommentIdsFromStorage(hub, "sess_a", sentIds);

      expect(remainingA.map((c) => c.id)).toEqual(["c3"]);
      expect(loadDiffReviewComments(hub, "sess_a").map((c) => c.id)).toEqual(["c3"]);
      // Session B must remain 100% untouched
      expect(loadDiffReviewComments(hub, "sess_b").map((c) => c.id)).toEqual(["b1"]);

      // Removing the last remaining ID clears the storage key
      const afterFinal = removeDiffReviewCommentIdsFromStorage(hub, "sess_a", new Set(["c3"]));
      expect(afterFinal).toEqual([]);
      expect(memStorage.getItem(diffReviewStorageKey(hub, "sess_a"))).toBeNull();
    });

    it("computeStableDiffFileKeys keeps keys invariant when earlier files are inserted/removed and disambiguates duplicates", () => {
      const before = [makeDiffFile("src/b.ts"), makeDiffFile("src/c.ts")];
      const afterPrepend = [
        makeDiffFile("src/a.ts"),
        makeDiffFile("src/b.ts"),
        makeDiffFile("src/c.ts"),
      ];

      expect(computeStableDiffFileKeys(before)).toEqual(["src/b.ts", "src/c.ts"]);
      expect(computeStableDiffFileKeys(afterPrepend)).toEqual([
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
      ]);

      // Duplicate filenames get `#1`, `#2` suffix only on subsequent occurrences
      const withDups = [
        makeDiffFile("src/dup.ts"),
        makeDiffFile("src/other.ts"),
        makeDiffFile("src/dup.ts"),
        makeDiffFile("src/dup.ts"),
      ];
      expect(computeStableDiffFileKeys(withDups)).toEqual([
        "src/dup.ts",
        "src/other.ts",
        "src/dup.ts#1",
        "src/dup.ts#2",
      ]);

      expect([...computeDefaultExpandedFileKeys(afterPrepend)]).toEqual([
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
      ]);
    });

    it("fences handleSendReviewComments and handleClearAllReviewComments with activeKeyRef and sentIds/capturedIds", () => {
      const diffSrc = readSrc("components", "DiffViewerPanel.tsx");
      expect(diffSrc).toContain("activeKeyRef.current === capturedKey");
      expect(diffSrc).toContain("removeDiffReviewCommentIdsFromStorage");
      expect(diffSrc).not.toContain("`${file.fileName}_${idx}`");
      expect(diffSrc).not.toContain("`${f.fileName}_${idx}`");
    });
  });

  // -------------------------------------------------------------------------
  // Fix 3 & Fix 4: WorkstreamDocsPanel, ArchiveTab, BriefTab, SessionsTab
  // -------------------------------------------------------------------------
  describe("[Fix 3 & 4] Workstream Studio deadlock, dirty guard, and cross-repo bind fixes", () => {
    it("WorkstreamDocsPanel provides inline load error retry and mid-save clobber protection", () => {
      const docsSrc = readSrc("views", "workstream", "WorkstreamDocsPanel.tsx");
      expect(docsSrc).toContain("loadDocError");
      expect(docsSrc).toContain('data-testid="workstream-doc-load-error"');
      expect(docsSrc).toContain('data-testid="workstream-doc-retry-btn"');
      expect(docsSrc).toContain("saveSeq === docReqSeqRef.current");
      expect(docsSrc).toContain("docTitleInputRef.current === submittedTitle");
      expect(docsSrc).toContain("docContentInputRef.current === submittedContent");
    });

    it("WorkstreamArchiveTab reports archiveDirty to WorkstreamView and fences closure generation with genSeqRef", () => {
      const archiveSrc = readSrc("views", "workstream", "WorkstreamArchiveTab.tsx");
      expect(archiveSrc).toContain("onArchiveDirtyChange");
      expect(archiveSrc).toContain("genSeqRef");
      expect(archiveSrc).toContain("if (seq !== genSeqRef.current) return;");
      expect(archiveSrc).toContain("disabled={generatingClosure}");

      const wsViewSrc = readSrc("views", "WorkstreamView.tsx");
      expect(wsViewSrc).toContain("archiveDirty");
      expect(wsViewSrc).toContain("onArchiveDirtyChange={handleArchiveDirtyChange}");
      expect(wsViewSrc).toContain("briefDirty || docDirty || archiveDirty");
      expect(wsViewSrc).toContain('subTab === "archive" && archiveDirtyRef.current');
    });

    it("WorkstreamBriefTab includes tagInputDraft in briefDirty and guards mid-save edits", () => {
      const briefSrc = readSrc("views", "workstream", "WorkstreamBriefTab.tsx");
      expect(briefSrc).toContain("Boolean(tagInputDraft.trim())");
      expect(briefSrc).toContain("editTitleRef.current === submittedTitle");
      expect(briefSrc).toContain("editBriefMdRef.current === submittedBriefMd");
      expect(briefSrc).toContain("editTagsTextRef.current === submittedTagsText");
    });

    it("WorkstreamSessionsTab clears sessWorktreePath when sessProjectId changes", () => {
      const sessSrc = readSrc("views", "workstream", "WorkstreamSessionsTab.tsx");
      expect(sessSrc).toContain('if (nextProjectId !== sessProjectId)');
      expect(sessSrc).toContain('setSessWorktreePath("")');
    });
  });

  // -------------------------------------------------------------------------
  // Fix 6: MarkdownRenderer CSV neutralization, <pre> file-ref guard & links
  // -------------------------------------------------------------------------
  describe("[Fix 6] MarkdownRenderer security & interactive link/code guards", () => {
    it("serializeTableToCsv neutralizes spreadsheet formula triggers including leading whitespace/control-char bypasses", () => {
      const rows = [
        ["Formula", "Bypass", "Tab", "Normal"],
        ["=CMD|'/C calc'!A0", "  =SUM(A1:A2)", "\t=1+1", "  plain text  "],
        ["+1+1", "\x00-2+3", "\r@SUM(1,2)", "42"],
      ];
      const csv = serializeTableToCsv(rows);
      const lines = csv.split("\n");
      expect(lines[0]).toBe("Formula,Bypass,Tab,Normal");
      expect(lines[1]).toBe("'=CMD|'/C calc'!A0,'=SUM(A1:A2),'\t=1+1,plain text");
      expect(lines[2]).toBe(`'+1+1,'\x00-2+3,"'\r@SUM(1,2)",42`);
    });

    it("does NOT turn unlanguaged fenced code blocks into clickable .nous-file-ref, while keeping inline file refs clickable", () => {
      const md = [
        "Inline ref: `apps/web/src/App.tsx`",
        "",
        "```",
        "apps/web/src/App.tsx",
        "```",
      ].join("\n");

      for (const streaming of [false, true]) {
        const html = renderToStaticMarkup(
          createElement(MarkdownRenderer, {
            content: md,
            eventId: `evt_${streaming}`,
            streaming,
            onFileClick: () => {},
          }),
        );
        // Exactly ONE .nous-file-ref (the inline code span), NEVER inside <pre>
        const fileRefMatches = html.match(/class="nous-file-ref"/g) ?? [];
        expect(fileRefMatches.length).toBe(1);
        const preMatch = /<pre>([\s\S]*?)<\/pre>/.exec(html);
        expect(preMatch).not.toBeNull();
        expect(preMatch![1]).not.toContain("nous-file-ref");
      }
    });

    it("classifyFallbackMarkdownHref & MarkdownRenderer preserve #anchor and mailto: without target=_blank and block unsafe schemes", () => {
      expect(classifyFallbackMarkdownHref("#overview")).toEqual({
        safeHref: "#overview",
        openInNewTab: false,
      });
      expect(classifyFallbackMarkdownHref("mailto:team@example.com")).toEqual({
        safeHref: "mailto:team@example.com",
        openInNewTab: false,
      });
      expect(classifyFallbackMarkdownHref("javascript:alert(1)")).toEqual({
        safeHref: undefined,
        openInNewTab: false,
      });
      expect(classifyFallbackMarkdownHref("data:text/html,<script>alert(1)</script>")).toEqual({
        safeHref: undefined,
        openInNewTab: false,
      });
      expect(classifyFallbackMarkdownHref("//evil.example.com/phish")).toEqual({
        safeHref: undefined,
        openInNewTab: false,
      });

      const html = renderToStaticMarkup(
        createElement(MarkdownRenderer, {
          content:
            "[Jump](#sec-1) · [Email](mailto:dev@example.com) · [Bad](javascript:alert(1))",
          eventId: "evt_links",
        }),
      );
      expect(html).toContain('<a href="#sec-1">Jump</a>');
      expect(html).toContain('<a href="mailto:dev@example.com">Email</a>');
      expect(html).not.toContain('href="#sec-1" target="_blank"');
      expect(html).not.toContain('href="mailto:dev@example.com" target="_blank"');
      expect(html).not.toContain("javascript:");
    });
  });

  // -------------------------------------------------------------------------
  // Fix 7 & Fix 8: ObservatoryView fencing, validation, NaN guards, CSV
  // -------------------------------------------------------------------------
  describe("[Fix 7 & 8] ObservatoryView seq-fencing, budget validation, NaN/Infinity & CSV guards", () => {
    it("validateBudgetUsdInputs rejects zero/negative/malformed/soft>hard and accepts valid USD inputs", () => {
      expect(validateBudgetUsdInputs("", "").ok).toBe(false);
      expect(validateBudgetUsdInputs("0", "").ok).toBe(false);
      expect(validateBudgetUsdInputs("-5", "10").ok).toBe(false);
      expect(validateBudgetUsdInputs("5", "NaN").ok).toBe(false);
      expect(validateBudgetUsdInputs("5", "abc").ok).toBe(false);
      expect(validateBudgetUsdInputs("Infinity", "20").ok).toBe(false);
      expect(validateBudgetUsdInputs("25", "10").ok).toBe(false);

      expect(validateBudgetUsdInputs("5", "20")).toEqual({
        ok: true,
        softWarnUsd: 5,
        hardLimitUsd: 20,
      });
      expect(validateBudgetUsdInputs("10", "10")).toEqual({
        ok: true,
        softWarnUsd: 10,
        hardLimitUsd: 10,
      });
      expect(validateBudgetUsdInputs("", "15.5")).toEqual({
        ok: true,
        softWarnUsd: null,
        hardLimitUsd: 15.5,
      });
    });

    it("safeNonNegFinite and escapeCsvField sanitize non-finite numbers and leading-whitespace formula payloads", () => {
      expect(obsSafeNonNegFinite(Number.NaN)).toBe(0);
      expect(obsSafeNonNegFinite(Number.POSITIVE_INFINITY)).toBe(0);
      expect(obsSafeNonNegFinite(-12)).toBe(0);
      expect(obsSafeNonNegFinite(42.5)).toBe(42.5);

      expect(escapeCsvField(" =CMD|' /C calc'!A0")).toBe("' =CMD|' /C calc'!A0");
      expect(escapeCsvField("\x00+1+1")).toBe("'\x00+1+1");
      expect(escapeCsvField("\t=HYPERLINK()")).toBe("'\t=HYPERLINK()");
      expect(escapeCsvField("\r-2")).toBe(`"'\r-2"`);
      expect(escapeCsvField("plain")).toBe("plain");
    });

    it("ObservatoryView renders valid chart bars and zero NaN/Infinity when dailyUsage/byBot contain malformed values", () => {
      const dailyUsage = [
        {
          date: "2026-12-27",
          grossInput: Number.NaN,
          uncachedInput: Number.NaN,
          cachedInput: Number.POSITIVE_INFINITY,
          output: Number.NaN,
          steps: 3,
          sessions: 1,
        },
        {
          date: "2026-12-28",
          grossInput: 100_000,
          uncachedInput: 40_000,
          cachedInput: 60_000,
          output: 8_000,
          steps: 12,
          sessions: 2,
        },
      ];
      const byBot = [
        {
          botId: "bot_bad",
          name: "MalformedBot",
          slug: "malformed-bot",
          sessionCount: 1,
          grossInput: Number.NaN,
          uncachedInput: Number.POSITIVE_INFINITY,
          cachedInput: Number.NaN,
          output: Number.NaN,
          weightedCostUnits: Number.NaN,
          cacheHitRatio: Number.NaN,
        },
        {
          botId: "bot_ok",
          name: "HealthyBot",
          slug: "healthy-bot",
          sessionCount: 2,
          grossInput: 100_000,
          uncachedInput: 40_000,
          cachedInput: 60_000,
          output: 8_000,
          weightedCostUnits: 78_000,
          cacheHitRatio: 0.6,
        },
      ];
      const overview: ObservatoryOverview = {
        generatedAt: 1_700_604_800_000,
        filters: { range: "7d" },
        tokens: {
          totalInput: 100_000,
          totalCached: 60_000,
          uncachedInput: 40_000,
          totalOutput: 8_000,
          cacheHitRatio: 0.6,
          estimatedCostUsd: Number.NaN,
        },
        sessions: { total: 3, byStatus: { completed: 3 } },
        jobs: { total: 0, byState: {} },
        drafts: { proposed: 0, applied: 0, rejected: 0 },
        toolStats: [],
        dailyUsage,
        byBot,
        recentRuns: [],
        toolLatencyByCategory: [],
        nodes: [],
      };

      const bots: BotSummary[] = [];
      const html = renderToStaticMarkup(
        createElement(
          ConfirmProvider,
          null,
          createElement(ObservatoryView, {
            hubUrl: "http://127.0.0.1:4190",
            overview,
            drafts: [],
            cronJobs: [],
            bots,
            onRefresh: () => {},
          }),
        ),
      );
      expect(html).not.toContain("NaN");
      expect(html).not.toContain("Infinity");
      // Healthy day bar must render at 100% height (not flattened to 0% by NaN day!)
      expect(html).toContain("height:100%");

      const csv = buildObservatoryUsageCsv({
        range: "7d",
        dailyUsage,
        byBot,
      });
      expect(csv).not.toContain("NaN");
      expect(csv).not.toContain("Infinity");
    });

    it("ObservatoryView wires AbortController + seqRef fencing, confirm delete, and Set busyBudgetIds", () => {
      const obsSrc = readSrc("views", "ObservatoryView.tsx");
      expect(obsSrc).toContain("overviewAbortRef");
      expect(obsSrc).toContain("overviewSeqRef");
      expect(obsSrc).toContain("anomaliesAbortRef");
      expect(obsSrc).toContain("anomaliesSeqRef");
      expect(obsSrc).toContain("budgetsAbortRef");
      expect(obsSrc).toContain("budgetsSeqRef");
      expect(obsSrc).toContain("consolidationsAbortRef");
      expect(obsSrc).toContain("consolidationsSeqRef");
      expect(obsSrc).toContain("const confirm = useConfirm();");
      expect(obsSrc).toContain("busyBudgetIds");
    });
  });

  // -------------------------------------------------------------------------
  // Fix 10: TaskCollaborationGraph, WorkstreamTraceTab, TokenFinOpsSankey
  // -------------------------------------------------------------------------
  describe("[Fix 10] TraceGraph self-loop width, popover clamping, federated click & Sankey NaN guard", () => {
    it("computeCollaborationGraphLayout expands layout.width to accommodate rightmost-column self-loop arcs & badges", () => {
      const trace: TaskTraceResponse = {
        rootSessionId: "sess_root",
        generatedAt: 1_700_000_010_000,
        summary: {
          botCount: 2,
          sessionCount: 3,
          delegationCount: 2,
          rolloverCount: 0,
          stepCount: 5,
          llmMs: 2_500,
          toolMs: 500,
          approvalWaitMs: 0,
          tokens: makeQuadrant(),
        },
        bots: [
          makeTraceBot({
            botId: "bot_a",
            name: "Planner",
            nodeId: "node_1",
            nodeName: "Mac",
            stepCount: 2,
            sessions: [
              makeTraceSession({
                sessionId: "sess_root",
                botId: "bot_a",
                rootSessionId: "sess_root",
              }),
            ],
          }),
          makeTraceBot({
            botId: "bot_b",
            name: "Worker",
            nodeId: "node_2",
            nodeName: "Linux",
            stepCount: 3,
            llmMs: 1_500,
            toolMs: 300,
            sessions: [
              makeTraceSession({
                sessionId: "sess_b",
                botId: "bot_b",
                nodeId: "node_2",
                parentSessionId: "sess_root",
                rootSessionId: "sess_root",
                edgeKind: "delegation",
                stepCount: 3,
              }),
            ],
          }),
        ],
        edges: [
          {
            fromBotId: "bot_a",
            toBotId: "bot_b",
            kind: "delegation",
            roundCount: 1,
            reportCount: 1,
            rounds: [],
          },
          {
            fromBotId: "bot_b",
            toBotId: "bot_b",
            kind: "delegation",
            roundCount: 2,
            reportCount: 0,
            rounds: [],
          },
        ],
        anomalies: [],
      };

      // Narrow expanded width (520px) where rightmost column sits near right edge
      const layout = computeCollaborationGraphLayout(trace, "expanded", 520);
      const selfLoop = layout.edges.find(
        (e) => e.fromNodeId === "bot_b" && e.toNodeId === "bot_b",
      );
      expect(selfLoop).toBeDefined();
      expect(layout.width).toBeGreaterThanOrEqual(Math.ceil(selfLoop!.badgeX + 28));
    });

    it("computeClampedEdgePopoverPosition clamps coordinates within viewport bounds", () => {
      // Near bottom-right corner on a compact viewport
      const pos = computeClampedEdgePopoverPosition({
        anchorRect: { left: 980, right: 1010, top: 720, bottom: 740, width: 30, height: 20 },
        viewportWidth: 1024,
        viewportHeight: 768,
        popoverWidth: 300,
        popoverHeight: 200,
        margin: 8,
      });
      expect(pos.left).toBeGreaterThanOrEqual(8);
      expect(pos.left + 300).toBeLessThanOrEqual(1024 - 8);
      expect(pos.top).toBeGreaterThanOrEqual(8);
      expect(pos.top + 200).toBeLessThanOrEqual(768 - 8);
    });

    it("TokenFinOpsSankey & TaskCollaborationGraph never render NaN% on malformed non-finite token quadrants", () => {
      expect(sankeySafeNonNegFinite(Number.NaN)).toBe(0);
      expect(sankeySafeNonNegFinite(Number.POSITIVE_INFINITY)).toBe(0);

      const brokenQuadrant: TokenQuadrant = {
        grossInput: Number.POSITIVE_INFINITY,
        cachedInput: Number.NaN,
        uncachedInput: Number.NaN,
        output: 500,
        weightedCostUnits: Number.NaN,
      };
      const trace: TaskTraceResponse = {
        rootSessionId: "sess_nan",
        generatedAt: 1_700_000_010_000,
        summary: {
          botCount: 1,
          sessionCount: 1,
          delegationCount: 0,
          rolloverCount: 0,
          stepCount: 1,
          llmMs: 500,
          toolMs: 0,
          approvalWaitMs: 0,
          tokens: brokenQuadrant,
        },
        bots: [
          makeTraceBot({
            botId: "bot_nan",
            name: "EdgeBot",
            nodeId: "node_1",
            nodeName: "Linux",
            stepCount: 1,
            llmMs: 500,
            toolMs: 0,
            tokens: brokenQuadrant,
            sessions: [
              makeTraceSession({
                sessionId: "sess_nan",
                botId: "bot_nan",
                rootSessionId: "sess_nan",
                stepCount: 1,
                tokens: brokenQuadrant,
              }),
            ],
          }),
        ],
        edges: [],
        anomalies: [],
      };

      const sankeyLayout = computeTokenSankeyLayout(trace, "gross");
      expect(Number.isFinite(sankeyLayout.totalValue)).toBe(true);
      for (const share of sankeyLayout.botShares) {
        expect(Number.isFinite(share.cacheHitRatio)).toBe(true);
        expect(Number.isFinite(share.flowShare)).toBe(true);
      }

      const flowLayout = computeDelegationFlowAttribution(trace, "gross");
      for (const n of flowLayout.nodes) {
        expect(Number.isFinite(n.cacheHitRatio)).toBe(true);
        expect(Number.isFinite(n.ownShare)).toBe(true);
      }

      const sankeyHtml = renderToStaticMarkup(
        createElement(TokenFinOpsSankey, {
          trace,
          metric: "gross",
          mode: "expanded",
          onSelectBot: () => {},
        }),
      );
      expect(sankeyHtml).not.toContain("NaN");
      expect(sankeyHtml).not.toContain("Infinity");

      const graphHtml = renderToStaticMarkup(
        createElement(TaskCollaborationGraph, {
          trace,
          metric: "gross",
          mode: "expanded",
          onSelectBot: () => {},
        }),
      );
      expect(graphHtml).not.toContain("NaN");
      expect(graphHtml).not.toContain("Infinity");
    });

    it("WorkstreamTraceTab wires federated group & external delegation selection callbacks and detail card", () => {
      const traceTabSrc = readSrc("views", "workstream", "WorkstreamTraceTab.tsx");
      expect(traceTabSrc).toContain("selectedFederatedGroupKey");
      expect(traceTabSrc).toContain("onSelectFederatedGroup");
      expect(traceTabSrc).toContain("onSelectExternalDelegation");
      expect(traceTabSrc).toContain('data-testid="workstream-federated-group-detail"');
    });
  });
});
