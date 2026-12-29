import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function readModuleBundle(srcRoot: string, relPaths: readonly string[]): string {
  const chunks: string[] = [];
  for (const rel of relPaths) {
    const abs = join(srcRoot, rel);
    const st = statSync(abs);
    if (st.isFile()) {
      chunks.push(readFileSync(abs, "utf8"));
    } else if (st.isDirectory()) {
      for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
          chunks.push(readFileSync(join(abs, entry.name), "utf8"));
        }
      }
    }
  }
  return chunks.join("\n");
}

function readAppBundle(srcRoot: string): string {
  return readModuleBundle(srcRoot, ["App.tsx", "lib/app-routing.ts", "hooks", "components/layout"]);
}

function readConversationStageBundle(srcRoot: string): string {
  return readModuleBundle(srcRoot, ["components/ConversationStage.tsx", "components/conversation"]);
}

function readRightInspectorBundle(srcRoot: string): string {
  return readModuleBundle(srcRoot, ["components/RightInspector.tsx", "components/inspector"]);
}
import { DiffFile } from "@git-diff-view/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // `@xterm/addon-fit` UMD bundle references `self` at module evaluation time (browser global missing in Node Vitest).
  if (typeof globalThis.self === "undefined") {
    (globalThis as unknown as Record<string, unknown>).self = globalThis;
  }
});
import {
  authenticateHubSession,
  classifyWorktreeHealth,
  createDebouncedScheduler,
  formatByteSize,
  formatDraftReviewFeedback,
  formatNodeDisplay,
  formatPermissionBadge,
  getHubApiToken,
  getSessionDisplayTitle,
  hubFetch,
  isInsecureRemoteHttp,
  normalizePermissionCapability,
  parseUnifiedDiff,
  parseWorkstreamTags,
  scaleCanvasPoint,
  setHubApiToken,
  suggestDocSlug,
  toWsUrl,
  utf8ByteLength,
  WORKSTREAM_BRIEF_MAX_BYTES,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WORKSTREAM_DOC_MAX_BYTES,
  WORKSTREAM_DOC_SLUG_RE,
  type DurableEventRecord,
  type SessionSummary,
  type UploadedArtifactRef,
  type WorkstreamWorktreeHealth,
} from "./lib/api.js";
import {
  buildConversationTimeline,
  computeCacheHitPercent,
  createRafDeltaBatcher,
  describeToolCall,
  extractOutboundDrafts,
  formatToolPayload,
  parseChannelMessage,
  parseChildReport,
  resolveCheckpointDiffRefs,
  splitUnifiedDiffByFile,
  stabilizeStreamingMarkdown,
} from "./lib/chat-stream.js";
import {
  buildSandboxedVisualSrcDoc,
  extractMessageSegments,
  INLINE_VISUAL_CSP,
  INLINE_VISUAL_SANDBOX,
} from "./lib/inline-visuals.js";
import {
  classifyHubNetwork,
  formatShortcut,
  inspectorShortcutLabel,
} from "./lib/platform.js";
import {
  computeContextWaterLevel,
  extractQuickReplyOptions,
} from "./lib/rollover-chains.js";
import { saveHubCredential, setAutostartEnabled } from "./lib/tauri-bridge.js";
import { SKILL_SLUG_RE } from "./components/BotKnowledgeEditor.js";
import { parseHighlightedSnippetSegments } from "./components/CommandPalette.js";
import { ConfirmQueueController } from "./components/ConfirmDialog.js";
import {
  buildRollbackResendPlan,
  evaluateLiveRolloverEvent,
  executeRollbackAndResend,
  extractBodyHeartbeats,
  filterDelegationChildSessions,
  groupChildReportsForTurn,
  highlightApprovalCommandLines,
  isSessionTurnActive,
  mergeReloadedSessionEvents,
  resolveSessionPropSyncAction,
  shouldReloadConversationEvents,
} from "./components/ConversationStage.js";
import { shouldAutoCollapseDiffFile } from "./components/DiffViewerPanel.js";
import { resolveTraceAbortRecovery } from "./components/RightInspector.js";
import {
  resolveSessionPlanHeaderState,
  SessionPlanBar,
  summarizeSessionPlan,
} from "./components/SessionPlanBar.js";
import {
  isNewerSemver,
  scheduleStartupUpdateCheck,
  WEB_APP_VERSION,
} from "./components/UpdateBanner.js";
import {
  DEFAULT_TOKEN_BUDGET_PER_ROOT,
  describeCronExpression,
  parseMaxDelegationDepth,
  parseTokenBudgetPerRoot,
} from "./views/BotHubView.js";
import {
  filterObservatoryRecentRuns,
  OBSERVATORY_CATEGORY_META,
  OBSERVATORY_TIME_RANGES,
} from "./views/ObservatoryView.js";
import {
  BROWSER_TAKEOVER_INPUT_ATTR,
  CDP_MODIFIER_ALT,
  CDP_MODIFIER_CTRL,
  CDP_MODIFIER_META,
  CDP_MODIFIER_SHIFT,
  computeCdpModifiers,
  getBrowserInstallCliCommand,
  isBrowserTakeoverInputFocused,
  mapRemoteKeyboardEvent,
  normalizeBrowserNavigateUrl,
  resolveDefaultStreamModeForTab,
  resolveInboundDeepLinkLeaseOwnership,
  shouldBypassGlobalShortcutForBrowserTakeover,
  shouldBypassNativeMenuActionForBrowserTakeover,
  shouldReleaseLeaseOnUnmount,
} from "./lib/browser-takeover-ux.js";
import {
  classifyDurableWsEvent,
  hashToRoute,
  nextWsReconnectDelayMs,
  resolveLogicalLaneKey,
  retainLiveRolloverOnRouteChange,
  routesEqual,
  routeToHash,
  WS_BACKOFF_BASE_MS,
  WS_BACKOFF_MAX_MS,
  type LiveRolloverEvent,
  type MainRoute,
} from "./App.js";

describe("@nous/web cockpit utilities", () => {
  it("compares SemVer release tags accurately for updater notifications", () => {
    expect(WEB_APP_VERSION).toBe("0.9.0");
    expect(isNewerSemver("v0.9.0", "0.8.0")).toBe(true);
    expect(isNewerSemver("v0.8.0", "0.7.5")).toBe(true);
    expect(isNewerSemver("v0.7.5", "0.7.4")).toBe(true);
    expect(isNewerSemver("v0.7.4", "0.7.3")).toBe(true);
    expect(isNewerSemver("v0.7.3", "0.7.2")).toBe(true);
    expect(isNewerSemver("0.8.0", "0.7.2")).toBe(true);
    expect(isNewerSemver("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerSemver("v0.7.2", "0.7.2")).toBe(false);
    expect(isNewerSemver("0.7.1", "0.7.2")).toBe(false);
    expect(isNewerSemver("0.7.2", "0.7.2-rc.1")).toBe(true);
    expect(isNewerSemver("0.7.2-rc.1", "0.7.2")).toBe(false);
    expect(isNewerSemver("not-a-version", "0.7.2")).toBe(false);
  });

  it("PR #15 P2-3: coalesces burst WS durable refreshes via createDebouncedScheduler", async () => {
    let calls = 0;
    const scheduler = createDebouncedScheduler(() => {
      calls += 1;
    }, 35);

    for (let i = 0; i < 12; i++) {
      scheduler.schedule();
    }
    expect(calls).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);

    scheduler.schedule();
    scheduler.cancel();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);
  });

  it("PR #16: stabilizes streaming code fences, groups conversation timelines, splits multi-file diffs, and coalesces deltas", async () => {
    // 1. Streaming unclosed code fence stabilization
    expect(stabilizeStreamingMarkdown("Here is code:\n```ts\nconst x = 1;")).toBe(
      "Here is code:\n```ts\nconst x = 1;\n```",
    );
    expect(stabilizeStreamingMarkdown("```ts\nconst x = 1;\n```")).toBe("```ts\nconst x = 1;\n```");

    // 2. Remote plaintext HTTP detector
    expect(isInsecureRemoteHttp("http://127.0.0.1:8787")).toBe(false);
    expect(isInsecureRemoteHttp("http://localhost:8787")).toBe(false);
    expect(isInsecureRemoteHttp("https://hub.example.test")).toBe(false);
    expect(isInsecureRemoteHttp("http://192.0.2.10:8790")).toBe(true);

    // 3. Conversation timeline grouping (paired tool calls + persisted thinking + checkpoint numstat + child delegation)
    const turns = buildConversationTimeline(
      [
        {
          seq: 1,
          eventId: "e1",
          sessionId: "sess_parent",
          turnIndex: 1,
          generation: 1,
          kind: "user_msg",
          payload: { text: "Check repo status", permissionLevel: "L1" },
          createdAt: 1000,
        },
        {
          seq: 2,
          eventId: "e2",
          sessionId: "sess_parent",
          turnIndex: 1,
          generation: 1,
          kind: "tool_call",
          payload: { callId: "c1", name: "nous_bot_delegate", input: { targetBot: "worker", task: "inspect" } },
          createdAt: 1010,
        },
        {
          seq: 3,
          eventId: "e3",
          sessionId: "sess_parent",
          turnIndex: 1,
          generation: 1,
          kind: "tool_result",
          payload: { callId: "c1", output: "Spawned sess_child1", isError: false, durationMs: 120 },
          createdAt: 1130,
        },
        {
          seq: 4,
          eventId: "e4",
          sessionId: "sess_parent",
          turnIndex: 1,
          generation: 1,
          kind: "assistant_final",
          payload: { finalText: "All checks passed.", thinkingText: "Analyzed delegate output", thinkingDurationMs: 1400 },
          createdAt: 1200,
        },
        {
          seq: 5,
          eventId: "e5",
          sessionId: "sess_parent",
          turnIndex: 1,
          generation: 1,
          kind: "checkpoint",
          payload: {
            turnIndex: 1,
            refName: "refs/agentos/checkpoints/sess_parent/turn/1",
            commitOid: "abcdef123456",
            prevRefName: "HEAD",
            filesChanged: 2,
            additions: 14,
            deletions: 3,
          },
          createdAt: 1250,
        },
      ],
      [
        {
          id: "sess_child1",
          botId: "bot_worker",
          nodeId: "node-2",
          parentSessionId: "sess_parent",
          provider: "agy-acp",
          model: "gemini-2.5-pro",
          effort: "medium",
          generation: 1,
          status: "idle",
          turnCount: 1,
          totalInputTokens: 100,
          totalCachedTokens: 50,
          totalOutputTokens: 40,
          createdAt: 1050,
          updatedAt: 1120,
        },
      ],
    );

    expect(turns).toHaveLength(1);
    expect(turns[0]?.tools).toHaveLength(1);
    expect(turns[0]?.tools[0]?.category).toBe("delegate");
    expect(turns[0]?.tools[0]?.durationMs).toBe(120);
    expect(turns[0]?.delegations).toHaveLength(1);
    expect(turns[0]?.thinkingText).toBe("Analyzed delegate output");
    expect(turns[0]?.checkpoint?.filesChanged).toBe(2);
    expect(turns[0]?.checkpoint?.additions).toBe(14);

    // 4. Multi-file unified diff splitter
    const multiDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1;",
      "+const a = 2;",
      " export { a };",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,2 @@",
      " # Title",
      "+Added line",
    ].join("\n");
    const split = splitUnifiedDiffByFile(multiDiff);
    expect(split).toHaveLength(2);
    expect(split[0]).toMatchObject({ fileName: "src/a.ts", fileLang: "typescript", additions: 1, deletions: 1 });
    expect(split[1]).toMatchObject({ fileName: "README.md", fileLang: "markdown", additions: 1, deletions: 0 });
    const df = new DiffFile(
      split[0]!.fileName,
      "",
      split[0]!.fileName,
      "",
      split[0]!.hunks,
      split[0]!.fileLang,
      split[0]!.fileLang,
    );
    df.initRaw();
    df.buildSplitDiffLines();
    df.buildUnifiedDiffLines();
    expect(df.splitLineLength).toBeGreaterThan(0);
    expect(df.unifiedLineLength).toBeGreaterThan(0);

    // 5. rAF delta batcher
    const flushed: string[][] = [];
    const batcher = createRafDeltaBatcher<string>((items) => flushed.push(items));
    batcher.push("a");
    batcher.push("b");
    batcher.flushNow();
    expect(flushed).toEqual([["a", "b"]]);
  });

  it("scales canvas pointer coordinates accurately against frame metadata deviceWidth/deviceHeight", () => {
    const pt = scaleCanvasPoint({
      clientX: 420,
      clientY: 258.25,
      rectLeft: 100,
      rectTop: 100,
      rectWidth: 640,
      rectHeight: 316.5,
      deviceWidth: 1280,
      deviceHeight: 633,
    });
    expect(pt).toEqual({ x: 640, y: 317 });
  });

  it("parses unified git diffs into syntax-highlighted hunk, add, del, and context lines", () => {
    const diff = [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,2 +1,2 @@",
      "-export const version = 1;",
      "+export const version = 2;",
      " export const ok = true;",
    ].join("\n");

    const lines = parseUnifiedDiff(diff);
    expect(lines.find((l) => l.kind === "del")?.text).toBe("-export const version = 1;");
    expect(lines.find((l) => l.kind === "add")?.text).toBe("+export const version = 2;");
    expect(lines.find((l) => l.kind === "hunk")?.lineNo).toBe("@@");
  });

  it("converts HTTP/HTTPS Hub URLs cleanly to WS/WSS endpoints", () => {
    expect(toWsUrl("http://127.0.0.1:8787/", "/ws/ui")).toBe("ws://127.0.0.1:8787/ws/ui");
    expect(toWsUrl("https://hub.example.com", "/ws/browser/n1/work")).toBe(
      "wss://hub.example.com/ws/browser/n1/work",
    );
  });

  it("enforces strict Inline Visuals sandbox=allow-scripts (NO allow-same-origin) and zero-network CSP", () => {
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_SANDBOX).not.toContain("allow-same-origin");
    expect(INLINE_VISUAL_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );

    const md = [
      "Summary before chart.",
      "```nous-visual Latency Breakdown",
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<base href="https://evil.example.com/">',
      '<div id="chart">42ms</div><script>document.getElementById("chart").textContent += " OK";</script>',
      "```",
      "Conclusion after chart.",
    ].join("\n");

    const segs = extractMessageSegments(md, "evt_1");
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: "text", content: "Summary before chart." });
    expect(segs[1]?.kind).toBe("visual");
    if (segs[1]?.kind === "visual") {
      expect(segs[1].title).toBe("Latency Breakdown");
      const doc = buildSandboxedVisualSrcDoc(segs[1].html, segs[1].id, "dark");
      expect(doc).toContain(`content="${INLINE_VISUAL_CSP}"`);
      expect(doc).not.toContain("default-src *");
      expect(doc).not.toContain("evil.example.com");
      expect(doc).toContain("nous-visual-resize");
      expect(doc).toContain("color-scheme: dark");
    }
    expect(segs[2]).toEqual({ kind: "text", content: "Conclusion after chart." });
  });

  // =========================================================================
  // PR #17 DoD Unit Tests
  // =========================================================================

  it("PR #17 P0-11: buildConversationTimeline clears zombie running tools and pending approvals on cancelled", () => {
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "ev1",
        sessionId: "sess_cancel",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Deploy changes", permissionLevel: "L2" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "ev2",
        sessionId: "sess_cancel",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "call_git", name: "run_command", input: { command: "git push origin main" } },
        createdAt: 1010,
      },
      {
        seq: 3,
        eventId: "ev3",
        sessionId: "sess_cancel",
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "appr_1",
          toolName: "run_command",
          summary: "Push to remote",
          commandPreview: "git push origin main",
          level: "L2",
        },
        createdAt: 1020,
      },
      {
        seq: 4,
        eventId: "ev4",
        sessionId: "sess_cancel",
        turnIndex: 1,
        generation: 1,
        kind: "job_state",
        payload: { state: "cancelled", reason: "user_cancelled" },
        createdAt: 1200,
      },
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.cancelled).toBe(true);
    expect(turns[0]?.tools[0]?.status).toBe("cancelled");
    expect(turns[0]?.approvals[0]?.resolvedDecision).toBe("cancelled");
    expect(turns[0]?.approvals[0]?.cancelled).toBe(true);
  });

  it("PR #17 P0-09: buildConversationTimeline handles rollback truncation, Turn 0 HEAD rollback, and generation superseding", () => {
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "r1",
        sessionId: "sess_rb",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Turn 1 prompt", permissionLevel: "L1" },
        createdAt: 100,
      },
      {
        seq: 2,
        eventId: "r2",
        sessionId: "sess_rb",
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Turn 1 answer" },
        createdAt: 200,
      },
      {
        seq: 3,
        eventId: "r3",
        sessionId: "sess_rb",
        turnIndex: 2,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Old Turn 2 prompt", permissionLevel: "L1" },
        createdAt: 300,
      },
      {
        seq: 4,
        eventId: "r4",
        sessionId: "sess_rb",
        turnIndex: 2,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Old Turn 2 answer" },
        createdAt: 400,
      },
      {
        seq: 5,
        eventId: "r5",
        sessionId: "sess_rb",
        turnIndex: 1,
        generation: 2,
        kind: "rollback",
        payload: { targetTurnIndex: 1, refName: "refs/agentos/checkpoints/sess_rb/turn/1" },
        createdAt: 500,
      },
      {
        seq: 6,
        eventId: "r6",
        sessionId: "sess_rb",
        turnIndex: 2,
        generation: 2,
        kind: "user_msg",
        payload: { text: "New Turn 2 edited prompt", permissionLevel: "L1" },
        createdAt: 600,
      },
      {
        seq: 7,
        eventId: "r7",
        sessionId: "sess_rb",
        turnIndex: 2,
        generation: 2,
        kind: "assistant_final",
        payload: { finalText: "New Turn 2 fresh answer" },
        createdAt: 700,
      },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0]?.userEvent?.text).toBe("Turn 1 prompt");
    expect(turns[1]?.userEvent?.text).toBe("New Turn 2 edited prompt");
    expect(turns[1]?.assistantFinal?.finalText).toBe("New Turn 2 fresh answer");

    // Turn 0 (HEAD) rollback wipes all turns cleanly
    const wiped = buildConversationTimeline([
      {
        seq: 1,
        eventId: "z1",
        sessionId: "sess_rb0",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "First turn", permissionLevel: "L1" },
        createdAt: 100,
      },
      {
        seq: 2,
        eventId: "z2",
        sessionId: "sess_rb0",
        turnIndex: 0,
        generation: 2,
        kind: "rollback",
        payload: { targetTurnIndex: 0, refName: "HEAD" },
        createdAt: 200,
      },
    ]);
    expect(wiped).toHaveLength(0);
  });

  it("PR #17 P0-11: buildConversationTimeline supports structured child_report durable events", () => {
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "cr1",
        sessionId: "sess_root",
        turnIndex: 2,
        generation: 1,
        kind: "child_report",
        payload: {
          reports: [
            {
              childSessionId: "sess_sub_1",
              botName: "WorkerBot",
              status: "completed",
              summaryText: "## Audit Summary\n- All checks passed",
            },
          ],
        },
        createdAt: 2000,
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.userEvent).toBeUndefined();
    expect(turns[0]?.childReports).toHaveLength(1);
    expect(turns[0]?.childReports[0]).toMatchObject({
      botName: "WorkerBot",
      childSessionId: "sess_sub_1",
      status: "completed",
      body: "## Audit Summary\n- All checks passed",
    });
  });

  it("PR #17 P0-11: computeCacheHitPercent clamps safely when cachedTokens > inputTokens (fixes 470% bug)", () => {
    // Regression case: cachedTokens=14775, inputTokens=3146 used to display 470%
    expect(computeCacheHitPercent(3146, 14775)).toBe(82);
    expect(computeCacheHitPercent(3146, 14775)).toBeLessThanOrEqual(100);
    // Standard inclusive provider reporting (cached <= input)
    expect(computeCacheHitPercent(10000, 7500)).toBe(75);
    expect(computeCacheHitPercent(5000, 5000)).toBe(100);
    // Edge boundaries
    expect(computeCacheHitPercent(0, 1200)).toBe(100);
    expect(computeCacheHitPercent(1000, 0)).toBe(0);
    expect(computeCacheHitPercent(0, 0)).toBe(0);
    expect(computeCacheHitPercent(Number.NaN, 500)).toBe(100);
    expect(computeCacheHitPercent(1000, -5)).toBe(0);
  });

  it("PR #17 P0-11: parses wrapped channel messages, [CHILD_REPORT] blocks, and OUTBOUND_DRAFT markers", () => {
    const wrapped =
      "[TIER:L1]\n【来自主人飞书私聊 · chat_123】\n请检查今天构建是否全部通过\n（执行说明：若需回复群聊请使用 OUTBOUND_DRAFT 格式输出）";
    const parsedMsg = parseChannelMessage(wrapped);
    expect(parsedMsg.isWrapped).toBe(true);
    expect(parsedMsg.channelLabel).toBe("飞书私聊");
    expect(parsedMsg.body).toBe("请检查今天构建是否全部通过");
    expect(parsedMsg.bridgeContext).toContain("执行说明");

    const plain = parseChannelMessage("Run unit tests across packages");
    expect(plain.isWrapped).toBe(false);
    expect(plain.body).toBe("Run unit tests across packages");

    const rawChildReport =
      "[CHILD_REPORT from WorkerBot (session=sess_worker9, status=completed)]\n### 结果\n- 全部 14 项通过";
    const parsedReport = parseChildReport(rawChildReport);
    expect(parsedReport.isChildReport).toBe(true);
    expect(parsedReport.reports).toHaveLength(1);
    expect(parsedReport.reports[0]).toMatchObject({
      botName: "WorkerBot",
      childSessionId: "sess_worker9",
      status: "completed",
      body: "### 结果\n- 全部 14 项通过",
    });

    const withDraft = [
      "已完成检查，建议同步发布通知。",
      '<!-- OUTBOUND_DRAFT {"channel":"feishu","target":"Release Group","title":"v0.7.0 发布","content":"全部流水线已通过。"} -->',
    ].join("\n\n");
    const extracted = extractOutboundDrafts(withDraft);
    expect(extracted.cleanMarkdown).toBe("已完成检查，建议同步发布通知。");
    expect(extracted.drafts).toHaveLength(1);
    expect(extracted.drafts[0]).toMatchObject({
      channel: "feishu",
      target: "Release Group",
      title: "v0.7.0 发布",
      content: "全部流水线已通过。",
    });
  });

  it("PR #17 P1-08: describeToolCall separates file reads of nous_bot_delegate.json from real MCP delegation and unwraps Arguments", () => {
    // Reading a file whose filename contains `nous_bot_delegate.json` MUST be classified as `read`, NOT `delegate`
    const fileRead = describeToolCall("Read nous_bot_delegate.json", {
      path: "/workspace/schemas/nous_bot_delegate.json",
    });
    expect(fileRead.category).toBe("read");
    expect(fileRead.label).toBe("读取与检索");

    const viewCall = describeToolCall("view_file", {
      filePath: "configs/nous_bot_delegate.json",
    });
    expect(viewCall.category).toBe("read");

    // Real MCP delegation call with nested JSON string `Arguments`
    const realDelegate = describeToolCall("mcp__nous__nous_bot_delegate", {
      Arguments: JSON.stringify({
        targetBot: "ReviewBot",
        task: "Verify cross-platform diff viewer layout",
      }),
    });
    expect(realDelegate.category).toBe("delegate");
    expect(realDelegate.label).toBe("跨机委派 · ReviewBot");
    expect(realDelegate.detail).toContain("Verify cross-platform diff viewer layout");

    // Pretty-printing compressed JSON tool output
    expect(formatToolPayload('{"ok":true,"count":2}')).toBe('{\n  "ok": true,\n  "count": 2\n}');
  });

  it("honors authoritative backend toolCategory in describeToolCall & buildConversationTimeline and never classifies update_steps as shell", () => {
    const multiLinePython = [
      "python3 - <<'PY'",
      "import os",
      "files = os.listdir('.')",
      "data = open('foo.txt').read()",
      "st = os.stat('foo.txt')",
      "print(len(files), len(data), st.st_size)",
      "PY",
    ].join("\n");

    // (a) Multi-line python3 script containing list/read/stat with toolCategory="shell" -> exec / 执行命令
    const shellWithCat = describeToolCall(multiLinePython, {}, "shell");
    expect(shellWithCat.category).toBe("exec");
    expect(shellWithCat.label).toBe("执行命令");

    // Even without toolCategory, multi-line python script must not be hijacked by body keywords
    const shellNoCat = describeToolCall(multiLinePython, {});
    expect(shellNoCat.category).toBe("exec");
    expect(shellNoCat.label).toBe("执行命令");

    // (b) ACP file-read title `File <path>` with toolCategory="file_read" -> read / 读取与检索
    const fileReadWithCat = describeToolCall(
      "File ../../mcp/nous-hub_abc12345/nous_ask_decision.json",
      {},
      "file_read",
    );
    expect(fileReadWithCat.category).toBe("read");
    expect(fileReadWithCat.label).toBe("读取与检索");

    // Fallback without toolCategory also recognizes `^File\s+` as read
    const fileReadNoCat = describeToolCall(
      "File ../../mcp/nous-hub_abc12345/nous_ask_decision.json",
      {},
    );
    expect(fileReadNoCat.category).toBe("read");
    expect(fileReadNoCat.label).toBe("读取与检索");

    // (c) `Run update_steps` / `update_steps` MUST NOT render as exec / 执行命令 (even if legacy event has toolCategory="shell")
    for (const rawName of ["Run update_steps", "update_steps", "todo_write", "update_plan"]) {
      const noCat = describeToolCall(rawName, {});
      expect(noCat.category).not.toBe("exec");
      expect(noCat.label).not.toBe("执行命令");
      expect(noCat.label).toBe("更新计划");

      const legacyShellCat = describeToolCall(rawName, {}, "shell");
      expect(legacyShellCat.category).not.toBe("exec");
      expect(legacyShellCat.label).not.toBe("执行命令");
      expect(legacyShellCat.label).toBe("更新计划");
    }

    // (d) buildConversationTimeline passes payload.toolCategory into describeToolCall
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: "sess_cat_1",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "inspect" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "ev_t1",
        sessionId: "sess_cat_1",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: "c1",
          name: multiLinePython,
          input: {},
          toolCategory: "shell",
        },
        createdAt: 1001,
      },
      {
        seq: 3,
        eventId: "ev_t2",
        sessionId: "sess_cat_1",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: "c2",
          name: "File ../../mcp/nous-hub_abc12345/nous_ask_decision.json",
          input: {},
          toolCategory: "file_read",
        },
        createdAt: 1002,
      },
      {
        seq: 4,
        eventId: "ev_t3",
        sessionId: "sess_cat_1",
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: {
          callId: "c3",
          name: "Run update_steps",
          input: {},
          toolCategory: "other",
        },
        createdAt: 1003,
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.tools[0]?.category).toBe("exec");
    expect(turns[0]!.tools[0]?.label).toBe("执行命令");
    expect(turns[0]!.tools[1]?.category).toBe("read");
    expect(turns[0]!.tools[1]?.label).toBe("读取与检索");
    expect(turns[0]!.tools[2]?.category).toBe("other");
    expect(turns[0]!.tools[2]?.label).toBe("更新计划");
  });

  it("PR #17 P1-13: splitUnifiedDiffByFile handles .ets, spaces, CJK, renames, and binary files + DiffFile compatibility", () => {
    const complexDiff = [
      "diff --git a/entry/src/main/ets/pages/Index Page.ets b/entry/src/main/ets/pages/Index Page.ets",
      "--- a/entry/src/main/ets/pages/Index Page.ets",
      "+++ b/entry/src/main/ets/pages/Index Page.ets",
      "@@ -1,2 +1,3 @@",
      " @Entry",
      "-@Component struct Index {}",
      "+@Component struct Index { build() {} }",
      "+// ArkTS test",
      "diff --git a/docs/设计说明.md b/docs/设计说明.md",
      "--- a/docs/设计说明.md",
      "+++ b/docs/设计说明.md",
      "@@ -1 +1,2 @@",
      " # 概览",
      "+新增中文行",
      "diff --git a/src/old name.kts b/src/new name.kts",
      "similarity index 90%",
      "rename from src/old name.kts",
      "rename to src/new name.kts",
      "--- a/src/old name.kts",
      "+++ b/src/new name.kts",
      "@@ -1 +1 @@",
      "-val oldVal = 1",
      "+val newVal = 2",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");

    const parsed = splitUnifiedDiffByFile(complexDiff);
    expect(parsed).toHaveLength(4);

    // 1. HarmonyOS .ets with space in path
    expect(parsed[0]).toMatchObject({
      fileName: "entry/src/main/ets/pages/Index Page.ets",
      fileLang: "typescript",
      additions: 2,
      deletions: 1,
    });
    const etsDiffFile = new DiffFile(
      parsed[0]!.fileName,
      "",
      parsed[0]!.fileName,
      "",
      parsed[0]!.hunks,
      parsed[0]!.fileLang,
      parsed[0]!.fileLang,
    );
    etsDiffFile.initRaw();
    etsDiffFile.buildSplitDiffLines();
    etsDiffFile.buildUnifiedDiffLines();
    expect(etsDiffFile.splitLineLength).toBeGreaterThan(0);
    expect(etsDiffFile.unifiedLineLength).toBeGreaterThan(0);

    // 2. CJK filename
    expect(parsed[1]).toMatchObject({
      fileName: "docs/设计说明.md",
      fileLang: "markdown",
      additions: 1,
      deletions: 0,
    });

    // 3. Renamed .kts file with spaces
    expect(parsed[2]).toMatchObject({
      oldFileName: "src/old name.kts",
      fileName: "src/new name.kts",
      isRenamed: true,
      fileLang: "kotlin",
      additions: 1,
      deletions: 1,
    });

    // 4. Binary file
    expect(parsed[3]).toMatchObject({
      fileName: "assets/logo.png",
      isBinary: true,
      hunks: [],
    });

    // Auto-collapse lockfiles & huge diffs (> 400 lines), keep normal/binary files open
    expect(
      shouldAutoCollapseDiffFile({
        fileName: "pnpm-lock.yaml",
        fileLang: "yaml",
        additions: 10,
        deletions: 2,
        lineCount: 15,
        hunks: ["@@ -1 +1 @@"],
      }),
    ).toBe(true);
    expect(
      shouldAutoCollapseDiffFile({
        fileName: "src/huge.ts",
        fileLang: "typescript",
        additions: 450,
        deletions: 10,
        lineCount: 465,
        hunks: ["@@ -1 +1 @@"],
      }),
    ).toBe(true);
    expect(shouldAutoCollapseDiffFile(parsed[0]!)).toBe(false);
    expect(shouldAutoCollapseDiffFile(parsed[3]!)).toBe(false);
  });

  it("PR #17 P1-02/P1-04: classifies RFC1918/Tailscale CGNAT vs public HTTP and formats cross-OS shortcuts", () => {
    expect(classifyHubNetwork("http://localhost:8787")).toBe("local");
    expect(classifyHubNetwork("http://127.0.0.1:8787")).toBe("local");
    expect(classifyHubNetwork("http://10.20.30.40:8787")).toBe("private_lan");
    expect(classifyHubNetwork("http://172.16.5.4:8787")).toBe("private_lan");
    expect(classifyHubNetwork("http://192.168.1.50:8787")).toBe("private_lan");
    expect(classifyHubNetwork("http://100.64.12.34:8787")).toBe("private_lan");
    expect(classifyHubNetwork("http://100.127.0.1:8787")).toBe("private_lan");
    expect(classifyHubNetwork("https://hub.example.com")).toBe("https");
    expect(classifyHubNetwork("http://198.51.100.42:8787")).toBe("public_http");
    expect(classifyHubNetwork("http://hub.example.com")).toBe("public_http");

    expect(isInsecureRemoteHttp("http://10.20.30.40:8787")).toBe(false);
    expect(isInsecureRemoteHttp("http://100.64.12.34:8787")).toBe(false);
    expect(isInsecureRemoteHttp("http://198.51.100.42:8787")).toBe(true);

    expect(formatShortcut("K", { isMac: true })).toBe("⌘K");
    expect(formatShortcut("K", { isMac: false })).toBe("Ctrl+K");
    expect(formatShortcut("V", { isMac: false })).toBe("Ctrl+V");
    expect(inspectorShortcutLabel(true)).toBe("⌘.");
    expect(inspectorShortcutLabel(false)).toBe("Ctrl+\\");
  });

  it("PR #17 P1-10/P1-11/P2-9: parses maxDelegationDepth=0, validates skill slugs, formats Cron & node/session labels", () => {
    // Regression: Number("0") || 3 used to drop 0 to 3!
    expect(parseMaxDelegationDepth("0")).toBe(0);
    expect(parseMaxDelegationDepth(0)).toBe(0);
    expect(parseMaxDelegationDepth("4")).toBe(4);
    expect(parseMaxDelegationDepth("")).toBe(3);
    expect(parseMaxDelegationDepth("invalid")).toBe(3);
    expect(parseMaxDelegationDepth("-2")).toBe(0);
    expect(parseMaxDelegationDepth("99")).toBe(10);

    // Skill slug regex strictly matches backend
    expect(SKILL_SLUG_RE.test("release-checklist")).toBe(true);
    expect(SKILL_SLUG_RE.test("v2_audit")).toBe(true);
    expect(SKILL_SLUG_RE.test("_leading_underscore")).toBe(false);
    expect(SKILL_SLUG_RE.test("UpperCase")).toBe(false);
    expect(SKILL_SLUG_RE.test("bad/slash")).toBe(false);

    // Human-readable Chinese cron schedules
    expect(describeCronExpression("30 9 * * 1-5")).toBe("工作日 09:30");
    expect(describeCronExpression("0 8 * * *")).toBe("每天 08:00");
    expect(describeCronExpression("*/15 * * * *")).toBe("每 15 分钟");

    // Node display avoids double parentheses (P2-9)
    expect(formatNodeDisplay({ id: "dev_mac", name: "MacBook Pro (dev_mac)", platform: "darwin" })).toBe(
      "MacBook Pro · macOS",
    );
    expect(formatNodeDisplay({ id: "dev_win", name: "Workstation (Win)", platform: "win32" })).toBe(
      "Workstation · Windows",
    );

    // Session display title uses cleaned firstUserPreview instead of misleading "新对话"
    expect(
      getSessionDisplayTitle(
        {
          id: "sess_abc12345",
          title: null,
          firstUserPreview: "排查构建流水线缓存未命中问题",
          branchName: null,
          turnCount: 3,
        },
        "DevBot",
      ),
    ).toBe("排查构建流水线缓存未命中问题");
  });

  // =========================================================================
  // Workstreams & Plan B 2-State Permission Unit Tests
  // =========================================================================

  it("normalizes Plan B 2-state permissions cleanly (L0 stays read-only, L1 and legacy L2 converge to L1)", () => {
    expect(normalizePermissionCapability("L0")).toBe("L0");
    expect(normalizePermissionCapability("l0")).toBe("L0");
    expect(normalizePermissionCapability("L1")).toBe("L1");
    expect(normalizePermissionCapability("L2")).toBe("L1");
    expect(normalizePermissionCapability(undefined)).toBe("L1");

    expect(formatPermissionBadge("L0")).toMatchObject({
      level: "L0",
      shortLabel: "L0 只读",
      isLegacyL2: false,
    });
    expect(formatPermissionBadge("L1")).toMatchObject({
      level: "L1",
      shortLabel: "L1 可读写",
      isLegacyL2: false,
    });
    expect(formatPermissionBadge("L2")).toMatchObject({
      level: "L1",
      shortLabel: "L1 可读写",
      isLegacyL2: true,
    });
  });

  it("computes accurate UTF-8 byte budgets, parses tags, validates and suggests Workstream doc slugs", () => {
    expect(WORKSTREAM_BRIEF_MAX_BYTES).toBe(8192);
    expect(WORKSTREAM_DOC_MAX_BYTES).toBe(65536);
    expect(WORKSTREAM_CLOSURE_MAX_BYTES).toBe(8192);

    expect(utf8ByteLength("abc")).toBe(3);
    expect(utf8ByteLength("事项契约")).toBe(12); // 4 CJK chars * 3 UTF-8 bytes
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");

    expect(parseWorkstreamTags("release, backend，release,  perf \n api")).toEqual([
      "release",
      "backend",
      "perf",
      "api",
    ]);

    expect(WORKSTREAM_DOC_SLUG_RE.test("api-contract_v2")).toBe(true);
    expect(WORKSTREAM_DOC_SLUG_RE.test("-invalid")).toBe(false);
    expect(WORKSTREAM_DOC_SLUG_RE.test("InvalidCaps")).toBe(false);
    expect(WORKSTREAM_DOC_SLUG_RE.test(suggestDocSlug("API Contract v2"))).toBe(true);
    expect(suggestDocSlug("API Contract v2")).toBe("api-contract-v2");
    expect(WORKSTREAM_DOC_SLUG_RE.test(suggestDocSlug("中文方案设计"))).toBe(true);
  });

  it("classifies Workstream worktree Git health accurately for archive safety checks", () => {
    const baseWorktree = {
      id: "wt_1",
      nodeId: "node_1",
      projectId: "proj_1",
      workstreamId: "ws_1",
      repoPath: "/repo",
      worktreePath: "/repo/.nous-worktrees/feat-x",
      branch: "feat/x",
      baseRef: "main",
      cowStrategy: "apfs",
      status: "active" as const,
      lastUsedAt: 1000,
      createdAt: 1000,
    };

    const cleanItem: WorkstreamWorktreeHealth = {
      worktree: baseWorktree,
      nodeOnline: true,
      safeToRemove: true,
      status: {
        worktreePath: baseWorktree.worktreePath,
        branch: "feat/x",
        exists: true,
        ahead: 0,
        behind: 0,
        aheadOfBase: 0,
        mergedIntoBase: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        clean: true,
        files: [],
      },
    };
    expect(classifyWorktreeHealth(cleanItem)).toMatchObject({
      kind: "clean",
      requiresForce: false,
      canRemove: true,
    });

    const dirtyItem: WorkstreamWorktreeHealth = {
      ...cleanItem,
      safeToRemove: false,
      status: {
        ...cleanItem.status!,
        clean: false,
        unstagedCount: 2,
        untrackedCount: 1,
      },
    };
    expect(classifyWorktreeHealth(dirtyItem)).toMatchObject({
      kind: "dirty",
      requiresForce: true,
      canRemove: true,
    });

    const unmergedItem: WorkstreamWorktreeHealth = {
      ...cleanItem,
      safeToRemove: false,
      status: {
        ...cleanItem.status!,
        clean: true,
        aheadOfBase: 3,
        mergedIntoBase: false,
      },
    };
    expect(classifyWorktreeHealth(unmergedItem)).toMatchObject({
      kind: "unmerged",
      requiresForce: true,
      canRemove: true,
    });

    const offlineItem: WorkstreamWorktreeHealth = {
      worktree: baseWorktree,
      nodeOnline: false,
      safeToRemove: false,
      warning: "Node offline",
    };
    expect(classifyWorktreeHealth(offlineItem)).toMatchObject({
      kind: "offline",
      canRemove: false,
    });

    const missingDirItem: WorkstreamWorktreeHealth = {
      ...cleanItem,
      status: {
        ...cleanItem.status!,
        exists: false,
      },
    };
    expect(classifyWorktreeHealth(missingDirItem)).toMatchObject({
      kind: "missing",
      requiresForce: false,
      canRemove: true,
    });

    const cleanedItem: WorkstreamWorktreeHealth = {
      ...cleanItem,
      worktree: { ...baseWorktree, status: "cleaned" },
    };
    expect(classifyWorktreeHealth(cleanedItem)).toMatchObject({
      kind: "cleaned",
      canRemove: false,
    });
  });

  it("enforces ZERO native window.confirm / window.alert / window.prompt calls across apps/web/src", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && entry.name !== "web.test.ts") {
          files.push(full);
        }
      }
      return files;
    };

    const violations: string[] = [];
    const nativeDialogRe = /\bwindow\.(?:confirm|alert|prompt)\s*\(/;
    for (const file of walk(srcRoot)) {
      const stripped = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      if (nativeDialogRe.test(stripped)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it("formats draft review toast feedback accurately including bot-to-global fallback warning", () => {
    expect(
      formatDraftReviewFeedback({
        approve: true,
        requestedScope: "bot",
        res: { status: "applied", appliedScope: "bot", targetBotSlug: "mobile-dev", commitOid: "abcdef1234" },
      }),
    ).toEqual({
      variant: "success",
      message: "提案已批准并归入该 Bot 私有库 (mobile-dev) (abcdef1)",
    });

    expect(
      formatDraftReviewFeedback({
        approve: true,
        requestedScope: "bot",
        res: { status: "applied", appliedScope: "global", targetBotSlug: null, commitOid: "1234567890" },
      }),
    ).toEqual({
      variant: "warning",
      message: "来源 Bot 或会话已不存在，提案已自动回退归入全局知识库 (1234567)",
    });

    expect(
      formatDraftReviewFeedback({
        approve: true,
        requestedScope: "global",
        res: { status: "applied", appliedScope: "global", commitOid: "99887766" },
      }),
    ).toEqual({
      variant: "success",
      message: "提案已批准并提升至全局知识库 (9988776)",
    });

    expect(formatDraftReviewFeedback({ approve: false })).toEqual({
      variant: "success",
      message: "已驳回知识提案",
    });
  });

  // =========================================================================
  // PR #19 (v0.7.1) Web & Desktop UX Hardening Regression Tests
  // =========================================================================

  it("PR #19 FE-P0-3 / FE-P1-5: setAutostartEnabled(false) returns { ok: true, enabled: false } and surfaces errors cleanly (plus saveHubCredential errors)", async () => {
    const g = globalThis as unknown as {
      window?: {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      };
    };
    const prevWindow = g.window;

    try {
      // 1. Non-Tauri environment returns { ok: false }
      delete g.window;
      const nonTauri = await setAutostartEnabled(false);
      expect(nonTauri.ok).toBe(false);
      expect(nonTauri.enabled).toBe(true);
      expect(nonTauri.error).toBeTruthy();

      const nonTauriCred = await saveHubCredential("http://127.0.0.1:8787", "tok_test");
      expect(nonTauriCred.ok).toBe(false);
      expect(nonTauriCred.error).toBeTruthy();

      // 2. Tauri invoke resolves `false` when disabling autostart -> MUST be { ok: true, enabled: false }
      g.window = {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === "set_autostart_enabled") {
              return Boolean(args?.enabled);
            }
            if (cmd === "save_hub_credential") {
              return true;
            }
            throw new Error(`unexpected cmd: ${cmd}`);
          },
        },
      };

      expect(await setAutostartEnabled(false)).toEqual({ ok: true, enabled: false });
      expect(await setAutostartEnabled(true)).toEqual({ ok: true, enabled: true });
      expect(await saveHubCredential("http://127.0.0.1:8787", "tok_ok")).toEqual({ ok: true });

      // 3. Tauri invoke rejects with OS permission / keyring error -> { ok: false, error }
      g.window = {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string) => {
            if (cmd === "set_autostart_enabled") {
              throw new Error("Permission denied modifying Login Items");
            }
            if (cmd === "save_hub_credential") {
              throw new Error("OS keyring locked");
            }
            return null;
          },
        },
      };

      const errDisable = await setAutostartEnabled(false);
      expect(errDisable).toEqual({
        ok: false,
        enabled: true,
        error: "Permission denied modifying Login Items",
      });

      const errEnable = await setAutostartEnabled(true);
      expect(errEnable).toEqual({
        ok: false,
        enabled: false,
        error: "Permission denied modifying Login Items",
      });

      const errCred = await saveHubCredential("http://127.0.0.1:8787", "tok_fail");
      expect(errCred).toEqual({
        ok: false,
        error: "OS keyring locked",
      });
    } finally {
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }
  });

  it("PR #19 FE-P0-5: enforces ZERO `nous-segmented-item active` class mistakes across apps/web/src", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
      return files;
    };

    const violations: string[] = [];
    // Matches either literal `nous-segmented-item active` or template `nous-segmented-item ${... ? "active" : ""}`
    const badSegmentedRe = /nous-segmented-item[^"\n`]*\bactive\b/;
    for (const file of walk(srcRoot)) {
      const stripped = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      if (badSegmentedRe.test(stripped)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it("PR #19 FE-P1-5: ConfirmDialog queue enforces single-settle idempotency and never swallows queued dialogs", async () => {
    const ctrl = new ConfirmQueueController<{ title: string }>();

    const p1 = ctrl.enqueue({ title: "Dialog 1" });
    const p2 = ctrl.enqueue({ title: "Dialog 2" });
    const p3 = ctrl.enqueue({ title: "Dialog 3" });

    const firstId = ctrl.active!.id;
    expect(ctrl.active?.options.title).toBe("Dialog 1");

    // First settle dismisses Dialog 1 and advances active to Dialog 2
    expect(ctrl.settle(false, firstId)).toBe(true);
    expect(ctrl.active?.options.title).toBe("Dialog 2");
    const secondId = ctrl.active!.id;
    expect(secondId).not.toBe(firstId);

    // Duplicate settle with Dialog 1's ID (e.g. Dialog.Close + onOpenChange) MUST be a no-op and MUST NOT swallow Dialog 2!
    expect(ctrl.settle(false, firstId)).toBe(false);
    expect(ctrl.settle(true, firstId)).toBe(false);
    expect(ctrl.active?.options.title).toBe("Dialog 2");

    // Settle Dialog 2 as accepted -> advances to Dialog 3
    expect(ctrl.settle(true, secondId)).toBe(true);
    expect(ctrl.active?.options.title).toBe("Dialog 3");
    const thirdId = ctrl.active!.id;

    // Duplicate settle for Dialog 2 is ignored
    expect(ctrl.settle(false, secondId)).toBe(false);
    expect(ctrl.active?.options.title).toBe("Dialog 3");

    // Settle Dialog 3 -> queue empty
    expect(ctrl.settle(false, thirdId)).toBe(true);
    expect(ctrl.active).toBeNull();
    expect(ctrl.settle(false)).toBe(false);

    expect(await Promise.all([p1, p2, p3])).toEqual([false, true, false]);
  });

  it("PR #19 FE-P1-1: UpdateBanner startup timer survives early cancellation/remount and fires once with latest callback", () => {
    const alreadyCheckedRef = { current: false };
    let scheduledFn: (() => void) | null = null;
    let clearedCount = 0;
    let activeHandle = 0;

    const fakeSetTimer = (fn: () => void, ms: number) => {
      expect(ms).toBe(3000);
      scheduledFn = fn;
      activeHandle += 1;
      return activeHandle as unknown as ReturnType<typeof setTimeout>;
    };
    const fakeClearTimer = () => {
      clearedCount += 1;
      scheduledFn = null;
    };

    const calls: string[] = [];
    let currentTag = "initial";

    // Mount 1 (e.g. React StrictMode first effect run) cancelled before 3s fires
    const cleanup1 = scheduleStartupUpdateCheck({
      alreadyCheckedRef,
      trigger: () => calls.push(currentTag),
      delayMs: 3000,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    });
    expect(alreadyCheckedRef.current).toBe(false);
    cleanup1();
    expect(clearedCount).toBe(1);
    expect(alreadyCheckedRef.current).toBe(false);

    // Mount 2 (real mount) updates tag before timer fires -> fires once with latest tag
    currentTag = "settled-desktop-info";
    const cleanup2 = scheduleStartupUpdateCheck({
      alreadyCheckedRef,
      trigger: () => calls.push(currentTag),
      delayMs: 3000,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    });
    expect(scheduledFn).not.toBeNull();
    expect(alreadyCheckedRef.current).toBe(false);

    // Fire timer after 3s
    scheduledFn!();
    expect(alreadyCheckedRef.current).toBe(true);
    expect(calls).toEqual(["settled-desktop-info"]);

    // Subsequent mount/re-schedule after startup check already ran is a no-op
    scheduledFn = null;
    scheduleStartupUpdateCheck({
      alreadyCheckedRef,
      trigger: () => calls.push("should-not-run"),
      delayMs: 3000,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
    });
    expect(scheduledFn).toBeNull();
    expect(calls).toEqual(["settled-desktop-info"]);
    cleanup2();
  });

  it("PR #19 FE-P1-5: parseTokenBudgetPerRoot preserves 0 (unlimited), defaults to 10M, and rejects negative/invalid values", () => {
    expect(DEFAULT_TOKEN_BUDGET_PER_ROOT).toBe(10_000_000);
    expect(parseTokenBudgetPerRoot("0")).toBe(0);
    expect(parseTokenBudgetPerRoot(0)).toBe(0);
    expect(parseTokenBudgetPerRoot("10000000")).toBe(10_000_000);
    expect(parseTokenBudgetPerRoot("250000.9")).toBe(250_000);
    expect(parseTokenBudgetPerRoot("")).toBeUndefined();
    expect(parseTokenBudgetPerRoot("   ")).toBeUndefined();
    expect(parseTokenBudgetPerRoot("-1")).toBeUndefined();
    expect(parseTokenBudgetPerRoot("not-a-number")).toBeUndefined();
  });

  it("PR #19 FE-NEW-P1-1: hubFetch explicitToken and authenticateHubSession persistToken=false never leak or clobber active Hub token", async () => {
    const g = globalThis as unknown as {
      fetch: typeof fetch;
      window?: {
        location?: { origin: string };
        sessionStorage?: Storage;
      };
    };
    const prevFetch = g.fetch;
    const prevWindow = g.window;

    const capturedCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = v;
        }
      }
      capturedCalls.push({ url: String(input), headers: headersObj });
      return new Response(JSON.stringify({ ok: true, authenticated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      setHubApiToken("hub-a-secret-token");
      expect(getHubApiToken()).toBe("hub-a-secret-token");

      // Default hubFetch sends active Hub A token
      await hubFetch("http://hub-a.local:8787", "/api/v1/nodes");
      expect(capturedCalls.at(-1)?.headers.authorization).toBe("Bearer hub-a-secret-token");

      // (a) explicitToken: null MUST omit Authorization header completely (zero cross-Hub leak!)
      await hubFetch("http://hub-b.local:8787", "/api/v1/auth/status", { explicitToken: null });
      expect(capturedCalls.at(-1)?.url).toBe("http://hub-b.local:8787/api/v1/auth/status");
      expect(capturedCalls.at(-1)?.headers.authorization).toBeUndefined();
      expect(getHubApiToken()).toBe("hub-a-secret-token");

      // (b) explicitToken: "hub-b-tok" uses "hub-b-tok" without mutating Hub A's global token
      await hubFetch("http://hub-b.local:8787", "/api/v1/nodes", { explicitToken: "hub-b-tok" });
      expect(capturedCalls.at(-1)?.headers.authorization).toBe("Bearer hub-b-tok");
      expect(getHubApiToken()).toBe("hub-a-secret-token");

      // (c1) authenticateHubSession(persistToken: false) in cross-origin mode returns token without clobbering Hub A
      g.window = { location: { origin: "tauri://localhost" } };
      const crossResolved = await authenticateHubSession("http://hub-b.local:8787", "  hub-b-tok  ", {
        persistToken: false,
      });
      expect(crossResolved).toBe("hub-b-tok");
      expect(getHubApiToken()).toBe("hub-a-secret-token");

      // (c2) authenticateHubSession(persistToken: false) in same-origin mode returns null without wiping Hub A
      g.window = { location: { origin: "http://hub-b.local:8787" } };
      const sameOriginResolved = await authenticateHubSession("http://hub-b.local:8787", "hub-b-tok", {
        persistToken: false,
      });
      expect(sameOriginResolved).toBeNull();
      expect(getHubApiToken()).toBe("hub-a-secret-token");

      // (c3) Default persistToken=true updates global token in cross-origin mode
      g.window = { location: { origin: "tauri://localhost" } };
      const committed = await authenticateHubSession("http://hub-b.local:8787", "hub-b-tok");
      expect(committed).toBe("hub-b-tok");
      expect(getHubApiToken()).toBe("hub-b-tok");
    } finally {
      setHubApiToken(null);
      g.fetch = prevFetch;
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }
  });

  it("PR #19 FE-NEW-P1-2: parseHighlightedSnippetSegments safely splits FTS5 <mark> tags and fallback queries without HTML injection", () => {
    expect(
      parseHighlightedSnippetSegments(
        "…修复 <mark>workstream</mark> 检索 <mark>snippet</mark> 预览…",
        "workstream",
      ),
    ).toEqual([
      { text: "…修复 ", marked: false },
      { text: "workstream", marked: true },
      { text: " 检索 ", marked: false },
      { text: "snippet", marked: true },
      { text: " 预览…", marked: false },
    ]);

    // Case-insensitive <MARK> and hostile HTML tags stay plain text (never dangerouslySetInnerHTML)
    expect(
      parseHighlightedSnippetSegments(
        "<img src=x onerror=alert(1)> <MARK>audit</MARK>",
        "audit",
      ),
    ).toEqual([
      { text: "<img src=x onerror=alert(1)> ", marked: false },
      { text: "audit", marked: true },
    ]);

    // Fallback plain-text query highlighting escapes regex metacharacters cleanly
    expect(
      parseHighlightedSnippetSegments("Release v0.7.1 (rc) ready", "v0.7.1 (rc)"),
    ).toEqual([
      { text: "Release ", marked: false },
      { text: "v0.7.1 (rc)", marked: true },
      { text: " ready", marked: false },
    ]);
  });

  it("PR #19 FE-NEW-P1-5: ConnectHubScreen uses in-flow drag strip (no fixed overlay) and all 7 non-chat views use macDragRegionProps", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const connectSrc = readFileSync(join(srcRoot, "components", "ConnectHubScreen.tsx"), "utf8");
    expect(connectSrc).not.toContain('position: "fixed"');
    expect(connectSrc).toContain('flexDirection: "column"');
    expect(connectSrc).toContain('margin: "auto"');
    expect(connectSrc).toContain("macDragRegionProps");

    const sevenViews = [
      "NeedsYouView.tsx",
      "BotHubView.tsx",
      "ProjectView.tsx",
      "NodesView.tsx",
      "BrowserTakeoverView.tsx",
      "ObservatoryView.tsx",
      "SettingsView.tsx",
    ];
    for (const viewFile of sevenViews) {
      const content = readFileSync(join(srcRoot, "views", viewFile), "utf8");
      expect(content, `${viewFile} should use macDragRegionProps`).toContain("macDragRegionProps");
    }
  });

  it("PR #19 P2: resolveCheckpointDiffRefs preserves user-selected fromRef/toRef on silent refreshes unless refs disappeared or initialDiffRange changed", () => {
    const list = [
      { refName: "refs/agentos/checkpoints/s1/turn/1" },
      { refName: "refs/agentos/checkpoints/s1/turn/2" },
      { refName: "refs/agentos/checkpoints/s1/turn/3" },
    ];

    // 1. Initial non-silent load selects latest two checkpoints
    expect(
      resolveCheckpointDiffRefs({
        checkpoints: list,
        silent: false,
        currentFromRef: "HEAD",
        currentToRef: "",
        initialDiffRange: null,
        initialRangeChanged: false,
      }),
    ).toEqual({
      fromRef: "refs/agentos/checkpoints/s1/turn/2",
      toRef: "refs/agentos/checkpoints/s1/turn/3",
    });

    // 2. Silent refresh after new turn MUST preserve user's manual selection (HEAD -> turn/1)
    expect(
      resolveCheckpointDiffRefs({
        checkpoints: [...list, { refName: "refs/agentos/checkpoints/s1/turn/4" }],
        silent: true,
        currentFromRef: "HEAD",
        currentToRef: "refs/agentos/checkpoints/s1/turn/1",
        initialDiffRange: null,
        initialRangeChanged: false,
      }),
    ).toEqual({
      fromRef: "HEAD",
      toRef: "refs/agentos/checkpoints/s1/turn/1",
    });

    // 3. Silent refresh preserves WORKING_TREE selection as well
    expect(
      resolveCheckpointDiffRefs({
        checkpoints: list,
        silent: true,
        currentFromRef: "refs/agentos/checkpoints/s1/turn/1",
        currentToRef: "WORKING_TREE",
        initialDiffRange: null,
        initialRangeChanged: false,
      }),
    ).toEqual({
      fromRef: "refs/agentos/checkpoints/s1/turn/1",
      toRef: "WORKING_TREE",
    });

    // 4. Silent refresh falls back cleanly if a rolled-back ref no longer exists
    expect(
      resolveCheckpointDiffRefs({
        checkpoints: [{ refName: "refs/agentos/checkpoints/s1/turn/1" }],
        silent: true,
        currentFromRef: "refs/agentos/checkpoints/s1/turn/2",
        currentToRef: "refs/agentos/checkpoints/s1/turn/3",
        initialDiffRange: null,
        initialRangeChanged: false,
      }),
    ).toEqual({
      fromRef: "HEAD",
      toRef: "refs/agentos/checkpoints/s1/turn/1",
    });

    // 5. Explicit new initialDiffRange overrides current selection even on silent refresh
    expect(
      resolveCheckpointDiffRefs({
        checkpoints: list,
        silent: true,
        currentFromRef: "HEAD",
        currentToRef: "refs/agentos/checkpoints/s1/turn/3",
        initialDiffRange: {
          fromRef: "refs/agentos/checkpoints/s1/turn/1",
          toRef: "refs/agentos/checkpoints/s1/turn/2",
        },
        initialRangeChanged: true,
      }),
    ).toEqual({
      fromRef: "refs/agentos/checkpoints/s1/turn/1",
      toRef: "refs/agentos/checkpoints/s1/turn/2",
    });
  });

  // =========================================================================
  // v0.7.2 Wave 4 App Integration & Hardening Regression Tests
  // =========================================================================

  it("v0.7.2 PR-B-2 / PR-C-1: routeToHash and hashToRoute round-trip all cockpit routes and reject invalid hashes", () => {
    const cases: Array<{ route: MainRoute; hash: string }> = [
      { route: { kind: "inbox" }, hash: "#/needs-you" },
      { route: { kind: "workstreams" }, hash: "#/workstreams" },
      { route: { kind: "workstream", workstreamId: "ws_alpha_1" }, hash: "#/workstreams/ws_alpha_1" },
      {
        route: { kind: "workstream", workstreamId: "ws/with spaces & 需求" },
        hash: "#/workstreams/ws%2Fwith%20spaces%20%26%20%E9%9C%80%E6%B1%82",
      },
      { route: { kind: "session", sessionId: "sess_12345" }, hash: "#/session/sess_12345" },
      { route: { kind: "bot", botId: "bot_dev" }, hash: "#/bot/bot_dev" },
      { route: { kind: "bot", botId: "bot_dev", subTab: "knowledge" }, hash: "#/bot/bot_dev?tab=knowledge" },
      { route: { kind: "bot", botId: "bot_dev", subTab: "cron" }, hash: "#/bot/bot_dev?tab=cron" },
      { route: { kind: "bot", botId: "bot_dev", subTab: "settings" }, hash: "#/bot/bot_dev?tab=settings" },
      { route: { kind: "project", projectId: "proj_main" }, hash: "#/project/proj_main" },
      { route: { kind: "nodes" }, hash: "#/nodes" },
      { route: { kind: "browser" }, hash: "#/browser" },
      { route: { kind: "observatory" }, hash: "#/observatory" },
      { route: { kind: "settings" }, hash: "#/settings" },
    ];

    for (const { route, hash } of cases) {
      expect(routeToHash(route)).toBe(hash);
      expect(hashToRoute(hash)).toEqual(route);
    }

    // Default bot chats subTab serializes concisely without redundant query param
    expect(routeToHash({ kind: "bot", botId: "bot_dev", subTab: "chats" })).toBe("#/bot/bot_dev");
    // Tolerates trailing slashes & legacy #/inbox alias
    expect(hashToRoute("#/nodes/")).toEqual({ kind: "nodes" });
    expect(hashToRoute("#/workstreams/")).toEqual({ kind: "workstreams" });
    expect(hashToRoute("#/inbox")).toEqual({ kind: "inbox" });
    // Ignores unknown bot subTab query safely
    expect(hashToRoute("#/bot/bot_dev?tab=unknown")).toEqual({ kind: "bot", botId: "bot_dev" });

    // Rejects empty, unknown, missing-id, or malformed percent-encoded hashes
    expect(hashToRoute("")).toBeNull();
    expect(hashToRoute("#")).toBeNull();
    expect(hashToRoute("#/")).toBeNull();
    expect(hashToRoute("#/unknown")).toBeNull();
    expect(hashToRoute("#/session/")).toBeNull();
    expect(hashToRoute("#/bot/")).toBeNull();
    expect(hashToRoute("#/project/")).toBeNull();
    expect(hashToRoute("#/session/%E0%A4%A")).toBeNull();
    expect(hashToRoute("#/a/b/c")).toBeNull();
    expect(hashToRoute("plain-string")).toBeNull();
  });

  it("v0.7.2 PR-A-P0-8: nextWsReconnectDelayMs enforces capped exponential backoff (1s -> 2s -> 4s -> 8s -> 15s)", () => {
    expect(WS_BACKOFF_BASE_MS).toBe(1000);
    expect(WS_BACKOFF_MAX_MS).toBe(15000);
    expect(nextWsReconnectDelayMs(0)).toBe(1000);
    expect(nextWsReconnectDelayMs(1)).toBe(2000);
    expect(nextWsReconnectDelayMs(2)).toBe(4000);
    expect(nextWsReconnectDelayMs(3)).toBe(8000);
    expect(nextWsReconnectDelayMs(4)).toBe(15000);
    expect(nextWsReconnectDelayMs(8)).toBe(15000);
    // Negative / non-finite attempts clamp safely to base delay
    expect(nextWsReconnectDelayMs(-3)).toBe(1000);
    expect(nextWsReconnectDelayMs(Number.NaN)).toBe(1000);
  });

  it("v0.7.2 PR-A-P0-6 / PR-C-7: enforces ZERO hardcoded 钥匙串, ZERO hardcoded data-tauri-drag-region=\"\", and macDragRegionProps adoption across apps/web/src", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
      return files;
    };

    const hardcodedKeychainViolations: string[] = [];
    const hardcodedDragRegionViolations: string[] = [];
    const nativeDialogViolations: string[] = [];
    const nativeDialogRe = /\bwindow\.(?:confirm|alert|prompt)\s*\(/;
    const hardcodedDragAttrRe = /data-tauri-drag-region\s*=\s*(?:""|\{)/;

    for (const file of walk(srcRoot)) {
      const rel = file.slice(srcRoot.length + 1).replace(/\\/g, "/");
      const raw = readFileSync(file, "utf8");
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

      if (nativeDialogRe.test(stripped)) {
        nativeDialogViolations.push(rel);
      }
      if (rel !== "lib/platform.ts" && stripped.includes("钥匙串")) {
        hardcodedKeychainViolations.push(rel);
      }
      if (rel !== "lib/platform.ts" && hardcodedDragAttrRe.test(stripped)) {
        hardcodedDragRegionViolations.push(rel);
      }
    }

    expect(nativeDialogViolations).toEqual([]);
    expect(hardcodedKeychainViolations).toEqual([]);
    expect(hardcodedDragRegionViolations).toEqual([]);

    // Verify App.tsx (and extracted hooks/layout modules) wires macDragRegionProps, credentialStoreName,
    // setWindowThemeChrome, confirmAppQuit, PanelRight, WorkstreamListView, rollover folding, and plan badges
    const appSrc = readAppBundle(srcRoot);
    expect(appSrc).toContain("macDragRegionProps(isMacOverlay)");
    expect(appSrc).toContain("credentialStoreName()");
    expect(appSrc).toContain("setWindowThemeChrome(");
    expect(appSrc).toContain("confirmAppQuit()");
    expect(appSrc).toContain("<WorkstreamListView");
    expect(appSrc).toContain("<PanelRight");
    expect(appSrc).toContain("foldRolloverChains(");
    expect(appSrc).toContain("getSessionStatusMeta(");
    expect(appSrc).toContain("summarizeSessionPlan(");
    expect(appSrc).toContain("nous-sidebar-scroll-fade");
  });

  it("v0.7.2 architecture invariants: InlineVisualCard sandbox/CSP, BrowserTakeoverView strict real-ack, and zero MEMORY.md views", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));

    // 1. InlineVisualCard strictly uses sandbox={INLINE_VISUAL_SANDBOX} ("allow-scripts", NEVER "allow-same-origin") on every <iframe>
    const visualCardSrc = readFileSync(join(srcRoot, "components", "InlineVisualCard.tsx"), "utf8");
    const visualCardCode = visualCardSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const iframeTags = visualCardCode.match(/<iframe\b[\s\S]*?\/>/g) ?? [];
    expect(iframeTags.length).toBeGreaterThanOrEqual(2);
    for (const tag of iframeTags) {
      expect(tag).toContain("sandbox={INLINE_VISUAL_SANDBOX}");
      expect(tag).not.toContain("allow-same-origin");
    }
    expect(visualCardCode).not.toMatch(/sandbox\s*=\s*["'][^"']*allow-same-origin/i);
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );

    // 2. BrowserTakeoverView sends real ack ONLY after drawImage() completes, releases leases with keepalive, and wires onMouseMove
    const browserSrc = readFileSync(join(srcRoot, "views", "BrowserTakeoverView.tsx"), "utf8");
    const drawIdx = browserSrc.indexOf("drawImage(");
    const ackIdx = browserSrc.indexOf('type: "ack"');
    expect(drawIdx).toBeGreaterThan(-1);
    expect(ackIdx).toBeGreaterThan(drawIdx);
    // Ensure there is strictly one ack send site (inside img.onload after drawImage) — no fabricated synthetic acks!
    expect(browserSrc.match(/type:\s*["']ack["']/g)).toHaveLength(1);
    expect(browserSrc).toContain("keepalive: true");
    expect(browserSrc).toContain("onMouseMove=");

    // 3. Zero MEMORY.md editor views in BotHubView / BotKnowledgeEditor
    const botHubSrc = readFileSync(join(srcRoot, "views", "BotHubView.tsx"), "utf8");
    const knowledgeEditorSrc = readFileSync(join(srcRoot, "components", "BotKnowledgeEditor.tsx"), "utf8");
    expect(botHubSrc).not.toContain("MEMORY.md");
    expect(knowledgeEditorSrc).not.toContain("MEMORY.md");
  });

  // =========================================================================
  // v0.7.2b Seamless Rollover, Live Step Usage & Minimalist Observatory Tests
  // =========================================================================

  it("v0.7.2b §4.3: resolveLogicalLaneKey stays strictly invariant across rollover generations (zero ConversationStage remount)", () => {
    // 1. Explicit logicalLaneId stays identical from Gen#1 -> Gen#2 -> Gen#3
    const gen1 = { id: "sess_gen1", logicalLaneId: "lane_alpha" };
    const gen2 = { id: "sess_gen2", logicalLaneId: "lane_alpha" };
    const gen3 = { id: "sess_gen3", logicalLaneId: "lane_alpha" };
    expect(resolveLogicalLaneKey(gen1)).toBe("lane_alpha");
    expect(resolveLogicalLaneKey(gen2)).toBe("lane_alpha");
    expect(resolveLogicalLaneKey(gen3)).toBe("lane_alpha");

    // 2. Legacy Gen#1 without logicalLaneId -> Gen#2 inheriting logicalLaneId = Gen#1.id stays invariant!
    const legacyGen1 = { id: "sess_root_legacy", logicalLaneId: null };
    const legacyGen2 = { id: "sess_next_legacy", logicalLaneId: "sess_root_legacy" };
    const chain = { logicalLaneId: "sess_root_legacy", rootId: "sess_root_legacy" };
    expect(resolveLogicalLaneKey(legacyGen1, chain)).toBe("sess_root_legacy");
    expect(resolveLogicalLaneKey(legacyGen2, chain)).toBe("sess_root_legacy");
    expect(resolveLogicalLaneKey(legacyGen1, null)).toBe("sess_root_legacy");
    expect(resolveLogicalLaneKey(null)).toBe("");
  });

  it("v0.7.2b §5: ObservatoryView time windows, generic protocol categories, and Recent Runs filters stay objective & generic", () => {
    expect(OBSERVATORY_TIME_RANGES.map((r) => r.id)).toEqual(["today", "7d", "30d"]);
    expect(Object.keys(OBSERVATORY_CATEGORY_META).sort()).toEqual([
      "approval_wait",
      "browser",
      "computer",
      "delegate",
      "file_edit",
      "file_read",
      "mcp",
      "mobile",
      "other",
      "shell",
      "subagent",
    ]);
    expect(OBSERVATORY_CATEGORY_META.computer).toEqual({
      code: "computer",
      label: "桌面操控",
    });
    expect(OBSERVATORY_CATEGORY_META.mobile).toEqual({
      code: "mobile",
      label: "移动设备操控",
    });

    // Desktop CUA (Part D) UI fallback classification maps nous_computer_* / desktop_cua_* / computer.* -> "computer"
    const cuaSnapshot = describeToolCall("nous_computer_snapshot", { windowId: "win-101" });
    expect(cuaSnapshot.category).toBe("computer");
    expect(cuaSnapshot.label).toContain("桌面操控");
    expect(cuaSnapshot.detail).toBe("win-101");

    const cuaMcpAction = describeToolCall("mcp__nous__nous_computer_action", {
      Arguments: JSON.stringify({ action: "click", ref: "@u3" }),
    });
    expect(cuaMcpAction.category).toBe("computer");
    expect(cuaMcpAction.detail).toBe("click");

    const cuaRpc = describeToolCall("computer.screenshot", { windowId: "win-42" });
    expect(cuaRpc.category).toBe("computer");

    const cuaAlias = describeToolCall("desktop_cua_action", { action: "type_text" });
    expect(cuaAlias.category).toBe("computer");

    // File reads mentioning nous_computer in filename must still classify as "read"
    const cuaFileRead = describeToolCall("Read nous_computer_policy.json", {
      path: "/workspace/nous_computer_policy.json",
    });
    expect(cuaFileRead.category).toBe("read");

    const runs = [
      {
        rootSessionId: "sess_r1",
        latestSessionId: "sess_r1_g2",
        title: "Cross-host build",
        status: "idle",
        bots: [
          { botId: "bot_a", name: "Coordinator" },
          { botId: "bot_b", name: "Worker" },
        ],
        sessionCount: 4,
        delegationCount: 2,
        rolloverCount: 1,
        stepCount: 42,
        uncachedInput: 120_000,
        cachedInput: 880_000,
        output: 18_000,
        cacheHitRatio: 0.88,
        hasDelegation: true,
        hasRollover: true,
        isAbnormal: false,
        startedAt: 1_000,
        updatedAt: 2_000,
      },
      {
        rootSessionId: "sess_r2",
        latestSessionId: "sess_r2",
        title: "Single bot diagnostic",
        status: "cancelled",
        bots: [{ botId: "bot_a", name: "Coordinator" }],
        sessionCount: 1,
        delegationCount: 0,
        rolloverCount: 0,
        stepCount: 8,
        uncachedInput: 15_000,
        cachedInput: 45_000,
        output: 2_000,
        cacheHitRatio: 0.75,
        hasDelegation: false,
        hasRollover: false,
        isAbnormal: true,
        startedAt: 3_000,
        updatedAt: 4_000,
      },
    ];

    expect(filterObservatoryRecentRuns(runs, { filter: "all" }).map((r) => r.rootSessionId)).toEqual([
      "sess_r1",
      "sess_r2",
    ]);
    expect(
      filterObservatoryRecentRuns(runs, { filter: "delegation" }).map((r) => r.rootSessionId),
    ).toEqual(["sess_r1"]);
    expect(
      filterObservatoryRecentRuns(runs, { filter: "rollover" }).map((r) => r.rootSessionId),
    ).toEqual(["sess_r1"]);
    expect(
      filterObservatoryRecentRuns(runs, { filter: "abnormal" }).map((r) => r.rootSessionId),
    ).toEqual(["sess_r2"]);
    expect(
      filterObservatoryRecentRuns(runs, { filter: "all", botId: "bot_b" }).map((r) => r.rootSessionId),
    ).toEqual(["sess_r1"]);
    expect(
      filterObservatoryRecentRuns(runs, { filter: "abnormal", botId: "bot_b" }),
    ).toEqual([]);
  });

  it("v0.7.2b §3/§4/§5/§6.4: enforces App.tsx lane-keyed ConversationStage, step_usage & rollover WS wiring, ObservatoryView generic purity, and zero 切为主会话 legacy copy", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
      return files;
    };

    // 1. Zero legacy "切为主会话" copy anywhere in non-test web source files
    const legacyPromoteViolations: string[] = [];
    for (const file of walk(srcRoot)) {
      const rel = file.slice(srcRoot.length + 1).replace(/\\/g, "/");
      const stripped = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      if (stripped.includes("切为主会话")) {
        legacyPromoteViolations.push(rel);
      }
    }
    expect(legacyPromoteViolations).toEqual([]);

    // 2. App.tsx (and extracted hooks/layout) seamless rollover, live step_usage, sidebar ↻N badge, and Observatory trace drill-down wiring
    const appSrc = readAppBundle(srcRoot);
    expect(appSrc).toContain("key={activeLogicalLaneKey}");
    expect(appSrc).not.toContain("key={activeSession.id}");
    expect(appSrc).toContain("liveStepUsage={");
    expect(appSrc).toContain("liveRolloverEvent={liveRolloverEvent}");
    expect(appSrc).toContain("onSeamlessSessionRollover={cockpit.handleSeamlessSessionRollover}");
    expect(appSrc).toContain("onSeamlessSessionRollover={onSeamlessSessionRollover}");
    expect(appSrc).toContain("liveStreamStore.setStepUsageBatch(");
    expect(appSrc).toContain("initialFocusBotId={nav.inspectorFocusBotId}");
    expect(appSrc).toContain("onClearInitialFocusBotId={nav.handleClearInitialFocusBotId}");
    expect(appSrc).toContain("onOpenSessionWithTrace={");
    expect(appSrc).toContain('inner?.type === "step_usage"');
    expect(appSrc).toContain('kind === "session_rolled_over"');
    expect(appSrc).toContain("formatRolloverBadge(");

    // 3. ObservatoryView.tsx minimalist generic telemetry & zero business tool hardcoding
    const obsSrc = readFileSync(join(srcRoot, "views", "ObservatoryView.tsx"), "utf8");
    expect(obsSrc).toContain("macDragRegionProps(");
    expect(obsSrc).toContain("fetchObservatory(");
    expect(obsSrc).toContain("onOpenSessionWithTrace");
    expect(obsSrc).toContain("busyDraftId");
    expect(obsSrc).toContain("MarkdownRenderer");
    expect(obsSrc).toContain("formatRolloverBadge(");
    expect(obsSrc).toContain("formatTokenCompact(");
    expect(obsSrc).toContain("formatDurationHuman(");
    expect(obsSrc).toContain("用量与运行");
    expect(obsSrc).toContain("最近任务运行记录");
    expect(obsSrc).toContain("协议层通用工具类别延迟");
    expect(obsSrc).toContain("byState.waiting_approval");
    expect(obsSrc).not.toContain("byState.awaiting_approval");
    expect(obsSrc).not.toContain("canonicalizeObservatoryTool");
    expect(obsSrc).not.toMatch(/nous_bot_delegate|jira|confluence|gitlab|dingtalk/i);
  });

  // =========================================================================
  // v0.7.2 Pre-Merge Polish Wave 2 Regression Tests (App / Stage / Inspector)
  // =========================================================================

  it("v0.7.2 FE-P1-1: node_status/node_heartbeat/node_deleted never increment eventTick; ConversationStage reloads only on matching session or reconnectTick", () => {
    // 1. Node heartbeats & deletions NEVER increment eventTick or workstreamEventTick
    for (const kind of ["node_status", "node_heartbeat"] as const) {
      const cls = classifyDurableWsEvent({ kind });
      expect(cls.scopes).toEqual(["nodes"]);
      expect(cls.incrementEventTick).toBe(false);
      expect(cls.incrementWorkstreamEventTick).toBe(false);
    }
    const deletedNodeCls = classifyDurableWsEvent({ kind: "node_deleted" });
    expect(deletedNodeCls.scopes).toContain("nodes");
    expect(deletedNodeCls.incrementEventTick).toBe(false);
    expect(deletedNodeCls.incrementWorkstreamEventTick).toBe(false);

    // 2. workstream_updated routes strictly to workstreamEventTick with workstreamId (never session eventTick)
    const wsCls = classifyDurableWsEvent({
      kind: "workstream_updated",
      workstreamId: "ws_release_v1",
      payload: { workstreamId: "ws_release_v1" },
    });
    expect(wsCls.incrementEventTick).toBe(false);
    expect(wsCls.incrementWorkstreamEventTick).toBe(true);
    expect(wsCls.workstreamId).toBe("ws_release_v1");

    // 3. Session durable events increment session eventTick without polluting workstreamEventTick
    const toolCls = classifyDurableWsEvent({ kind: "tool_call", sessionId: "sess_alpha" });
    expect(toolCls.incrementEventTick).toBe(true);
    expect(toolCls.incrementWorkstreamEventTick).toBe(false);

    // 4. ConversationStage reload gate blocks unrelated sessions & idle ticks, allows matching session & reconnectTick
    expect(
      shouldReloadConversationEvents({
        targetChanged: true,
        eventTickChanged: false,
        reconnectTickChanged: false,
        activeStreamSessionId: "sess_alpha",
        lastEventSessionId: null,
      }),
    ).toBe(true);
    expect(
      shouldReloadConversationEvents({
        targetChanged: false,
        eventTickChanged: true,
        reconnectTickChanged: false,
        activeStreamSessionId: "sess_alpha",
        lastEventSessionId: "sess_other",
      }),
    ).toBe(false);
    expect(
      shouldReloadConversationEvents({
        targetChanged: false,
        eventTickChanged: true,
        reconnectTickChanged: false,
        activeStreamSessionId: "sess_alpha",
        lastEventSessionId: null,
      }),
    ).toBe(false);
    expect(
      shouldReloadConversationEvents({
        targetChanged: false,
        eventTickChanged: true,
        reconnectTickChanged: false,
        activeStreamSessionId: "sess_alpha",
        lastEventSessionId: "sess_alpha",
      }),
    ).toBe(true);
    expect(
      shouldReloadConversationEvents({
        targetChanged: false,
        eventTickChanged: false,
        reconnectTickChanged: true,
        activeStreamSessionId: "sess_alpha",
        lastEventSessionId: "sess_other",
      }),
    ).toBe(true);

    // 5. App.tsx (+ CenterStage/hooks) wires workstreamEventTick/lastEventWorkstreamId/reconnectTick to WorkstreamView & lastEventSessionId/reconnectTick to ConversationStage
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const appSrc = readAppBundle(srcRoot);
    expect(appSrc).toContain("workstreamEventTick={workstreamEventTick}");
    expect(appSrc).toContain("lastEventWorkstreamId={lastEventWorkstreamId}");
    expect(appSrc).toContain("reconnectTick={reconnectTick}");
    expect(appSrc).toContain("lastEventSessionId={lastEventSessionId}");
    expect(appSrc).toContain("classifyDurableWsEvent(");
  });

  it("v0.7.2 FE-P1-5: extractBodyHeartbeats folds Chinese progress lines (<120 chars) and coalesced progress blocks while preserving final conclusion", () => {
    // 1. Five real Chinese progress lines before a conclusion heading -> all 5 folded, conclusion preserved
    const chineseReport = [
      "正在拉取远端分支最新提交...",
      "正在等待构建队列就绪...",
      "- 已开始执行全量类型检查与单元测试",
      "* 排查中：核对异常超时重试逻辑",
      "同步中：更新本地构建缓存",
      "",
      "### 最终结论",
      "已完成全部修复，回归测试全部通过。",
    ].join("\n");
    const res1 = extractBodyHeartbeats(chineseReport);
    expect(res1.heartbeats).toEqual([
      "正在拉取远端分支最新提交...",
      "正在等待构建队列就绪...",
      "- 已开始执行全量类型检查与单元测试",
      "* 排查中：核对异常超时重试逻辑",
      "同步中：更新本地构建缓存",
    ]);
    expect(res1.finalBody).toBe("### 最终结论\n已完成全部修复，回归测试全部通过。");

    // 2. All remaining progress prefixes (等待 / 拉取中 / 编译中 / 执行中 / 检查中) fold cleanly
    const prefixReport = [
      "等待上游构建产物发布...",
      "拉取中：下载目标版本源码包",
      "编译中：构建核心协议模块",
      "执行中：运行多机集成测试",
      "检查中：校验构建产物完整性",
      "全部 40 项检查通过，可直接合入。",
    ].join("\n");
    const res2 = extractBodyHeartbeats(prefixReport);
    expect(res2.heartbeats).toHaveLength(5);
    expect(res2.finalBody).toBe("全部 40 项检查通过，可直接合入。");

    // 3. Long Chinese paragraph (>= 120 chars) starting with 正在 is NOT falsely folded
    const longLine = `正在${"分析核心调度状态机在多节点并发故障切换场景下的事务一致性与幂等重试表现".repeat(4)}，详细报告如下。`;
    expect(longLine.length).toBeGreaterThanOrEqual(120);
    const res3 = extractBodyHeartbeats(`${longLine}\n\n补充说明：无额外风险。`);
    expect(res3.heartbeats).toEqual([]);
    expect(res3.finalBody).toContain(longLine);

    // 4. Single lone Chinese progress line without following content is never dropped
    const res4 = extractBodyHeartbeats("正在拉取代码仓库...");
    expect(res4.heartbeats).toEqual([]);
    expect(res4.finalBody).toBe("正在拉取代码仓库...");

    // 5. Bullets inside a structured conclusion heading & code blocks are NOT falsely folded
    const structuredConclusion = [
      "### 排查结论",
      "已修复核心问题，后续注意事项：",
      "",
      "- 排查中发现两处边界条件已顺手补齐",
      "- 等待远端节点自动升级后验证",
      "",
      "```bash",
      "正在执行中的示例日志",
      "```",
    ].join("\n");
    const res5 = extractBodyHeartbeats(structuredConclusion);
    expect(res5.heartbeats).toEqual([]);
    expect(res5.finalBody).toContain("- 排查中发现两处边界条件已顺手补齐");
    expect(res5.finalBody).toContain("正在执行中的示例日志");

    // 6. Coalesced multi-report blocks via groupChildReportsForTurn keep ONLY final conclusion block in finalBody
    const grouped = groupChildReportsForTurn([
      {
        eventId: "ev_1",
        botName: "WorkerBot",
        childSessionId: "sess_child_1",
        status: "running",
        body: "正在拉取代码仓库...",
      },
      {
        eventId: "ev_2",
        botName: "WorkerBot",
        childSessionId: "sess_child_1",
        status: "completed",
        body: "编译中：构建核心包",
      },
      {
        eventId: "ev_3",
        botName: "WorkerBot",
        childSessionId: "sess_child_1",
        status: "completed",
        body: "检查中：核对回归断言\n\n### 终版结论\n修复已验证通过。",
      },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.finalBody).toBe("### 终版结论\n修复已验证通过。");
    expect(grouped[0]!.heartbeats).toEqual([
      "正在拉取代码仓库...",
      "编译中：构建核心包",
      "检查中：核对回归断言",
    ]);
  });

  it("v0.7.2 FE-P1-5: filterDelegationChildSessions excludes same-chain rollover successors while keeping genuine delegations", () => {
    const mkSession = (overrides: Partial<SessionSummary>): SessionSummary => ({
      id: "sess_base",
      botId: "bot_coord",
      nodeId: "node_a",
      provider: "claude",
      model: "claude-sonnet",
      effort: "medium",
      generation: 1,
      status: "idle",
      turnCount: 3,
      totalInputTokens: 1000,
      totalCachedTokens: 0,
      totalOutputTokens: 200,
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    });

    const gen1 = mkSession({
      id: "sess_gen1",
      rolledOverTo: "sess_gen2",
      logicalLaneId: "lane_main",
      status: "closed",
    });
    const gen2DirectNext = mkSession({
      id: "sess_gen2",
      parentSessionId: "sess_gen1",
      logicalLaneId: "lane_main",
    });
    const gen3ViaEdgeKind = mkSession({
      id: "sess_gen3",
      parentSessionId: "sess_gen2",
      edgeKind: "rollover",
    });
    const gen4ViaSegments = mkSession({
      id: "sess_gen4",
      parentSessionId: "sess_gen3",
    });
    const gen5ViaLane = mkSession({
      id: "sess_gen5",
      parentSessionId: "sess_gen1",
      logicalLaneId: "lane_main",
    });
    const realDelegation = mkSession({
      id: "sess_delegate_worker",
      botId: "bot_worker",
      nodeId: "node_b",
      parentSessionId: "sess_gen1",
      edgeKind: "delegation",
      logicalLaneId: "lane_worker_1",
    });

    const filtered = filterDelegationChildSessions(
      [gen2DirectNext, gen3ViaEdgeKind, gen4ViaSegments, gen5ViaLane, realDelegation],
      {
        session: gen1,
        activeStreamSessionId: gen1.id,
        rolloverSegments: [gen1, gen2DirectNext],
        chainGenerationIds: ["sess_gen1", "sess_gen2", "sess_gen4"],
      },
    );
    expect(filtered.map((s) => s.id)).toEqual(["sess_delegate_worker"]);
  });

  it("v0.7.2 FE-P1-2 / FE-P1-5 / FE-P1-6 / DESKTOP-P1-1 / P2: verifies Dialog workstream picker, quit ACK handshake, Hub URL boolean return, approval hljs highlighting, and RightInspector child-tab gating", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const appSrc = readAppBundle(srcRoot);
    const stageSrc = readConversationStageBundle(srcRoot);
    const inspectorSrc = readRightInspectorBundle(srcRoot);

    // 1. DESKTOP-P1-1: confirmQuitAck() called immediately on "quit-requested" BEFORE hasUnsavedDrafts / confirmAppQuit
    const quitBranchStart = appSrc.indexOf('action === "quit-requested"');
    const quitAckPos = appSrc.indexOf("confirmQuitAck()", quitBranchStart);
    const hasDraftsPos = appSrc.indexOf("hasUnsavedDrafts()", quitBranchStart);
    const confirmQuitPos = appSrc.indexOf("confirmAppQuit()", quitBranchStart);
    expect(quitBranchStart).toBeGreaterThan(-1);
    expect(quitAckPos).toBeGreaterThan(quitBranchStart);
    expect(quitAckPos).toBeLessThan(hasDraftsPos);
    expect(quitAckPos).toBeLessThan(confirmQuitPos);

    // 2. FE-P1-6 #2: handleUpdateHubUrl explicitly returns Promise<boolean> via performHubSwitch (true on connected, false otherwise)
    const switchStart = appSrc.indexOf("const performHubSwitch = useCallback(");
    const hubUrlStart = appSrc.indexOf("const handleUpdateHubUrl = useCallback(");
    const switchSlice = appSrc.slice(switchStart, hubUrlStart);
    const hubUrlSlice = appSrc.slice(hubUrlStart, hubUrlStart + 1200);
    expect(hubUrlSlice).toContain("): Promise<boolean> =>");
    expect(hubUrlSlice).toContain("performHubSwitch(");
    expect(switchSlice).toContain('if (status === "connected")');
    expect(switchSlice).toContain("return true;");
    expect(switchSlice).toContain("return false;");

    // 3. FE-P1-5 #1: App.tsx uses filterActiveFoldedChains and cascades archive/delete across rollover chain allIds
    expect(appSrc).toContain("filterActiveFoldedChains(");
    expect(appSrc).toContain("onArchive(sess, chain.allIds)");
    expect(appSrc).toContain("onDelete(sess, chain.allIds)");
    expect(appSrc).toContain("onArchiveSession={cockpit.handleArchiveSession}");
    expect(appSrc).toContain("onDeleteSession={cockpit.handleDeleteSession}");

    // 4. FE-P1-2: ConversationHeader workstream picker uses controlled Radix Dialog + rAF from mobile overflow DropdownMenu (no Popover)
    const headerSrc = readFileSync(
      join(srcRoot, "components", "conversation", "ConversationHeader.tsx"),
      "utf-8",
    );
    expect(headerSrc).toContain("@radix-ui/react-dialog");
    expect(headerSrc).not.toContain("@radix-ui/react-popover");
    expect(headerSrc).toContain("<Dialog.Root");
    expect(headerSrc).toContain("requestAnimationFrame(() => setWorkstreamModalOpen(true))");
    expect(headerSrc).toContain("同时归入其全部子会话");
    expect(stageSrc).toContain("bindSessionToWorkstream(");

    // 5. P2 ConversationStage: dead session.status === "cancelled" branch removed + hljs command highlighting works safely
    expect(stageSrc).not.toContain('session.status === "cancelled"');
    const bashTokens = highlightApprovalCommandLines(
      'git push --force origin "main"\nrm -rf /tmp/demo\necho "<img src=x onerror=alert(1)>"',
      "shell",
    );
    expect(bashTokens).toHaveLength(3);
    expect(bashTokens.flat().some((t) => Boolean(t.className && t.className.includes("hljs-")))).toBe(true);
    // Raw HTML payload stays plain decoded text tokens (zero HTML injection)
    const line3Text = bashTokens[2]!.map((t) => t.text).join("");
    expect(line3Text).toBe('echo "<img src=x onerror=alert(1)>"');

    // 6. P2 RightInspector: rollover-segment delegation tail=200 fetch is strictly gated on activeTab === "child"
    const tail200Idx = inspectorSrc.indexOf("tail: 200");
    expect(tail200Idx).toBeGreaterThan(-1);
    const effectWindow = inspectorSrc.slice(Math.max(0, tail200Idx - 1400), tail200Idx);
    expect(effectWindow).toContain('if (activeTab !== "child")');
  });

  // =========================================================================
  // v0.7.2 R2 Final Fix Regression Tests (FE-R2-P1-1 / P1-2 / P1-3 / P2)
  // =========================================================================

  it("v0.7.2 FE-R2-P1-1: consuming liveRolloverEvent and navigating back to Gen#1 clears event and never bounces back to Gen#2", () => {
    const liveEv: LiveRolloverEvent = {
      fromSessionId: "sess_gen1",
      toSessionId: "sess_gen2",
      logicalLaneId: "lane_alpha",
      generationIndex: 2,
      rolloverReason: "context_threshold",
      timestamp: 10_000,
    };

    // 1. Live rollover arriving while viewing Gen#1 triggers handoff AND immediate consumption
    let pendingLiveEvent: LiveRolloverEvent | null = liveEv;
    let activeStreamSessionId = "sess_gen1";
    let lastProcessedKey = "";
    const consume = () => {
      pendingLiveEvent = null;
    };

    const step1 = evaluateLiveRolloverEvent({
      event: pendingLiveEvent,
      activeStreamSessionId,
      lastProcessedKey,
    });
    expect(step1).toEqual({ action: "handoff_and_consume", key: "sess_gen1->sess_gen2" });
    lastProcessedKey = step1.action === "handoff_and_consume" ? step1.key : lastProcessedKey;
    consume();
    activeStreamSessionId = liveEv.toSessionId;

    expect(pendingLiveEvent).toBeNull();
    // Parent route catch-up to Gen#2 preserves stitched history
    expect(resolveSessionPropSyncAction("sess_gen2", activeStreamSessionId)).toBe("preserve_stitched");

    // 2. Route retention policy: ONLY retain when routeSessionId === toSessionId, NEVER for fromSessionId
    expect(retainLiveRolloverOnRouteChange(liveEv, "session", "sess_gen2")).toEqual(liveEv);
    expect(retainLiveRolloverOnRouteChange(liveEv, "session", "sess_gen1")).toBeNull();
    expect(retainLiveRolloverOnRouteChange(liveEv, "session", "sess_other")).toBeNull();
    expect(retainLiveRolloverOnRouteChange(liveEv, "inbox", null)).toBeNull();

    // 3. User switches back to Gen#1 via「历史前序」-> clean reset + stays on Gen#1 without bouncing to Gen#2
    pendingLiveEvent = retainLiveRolloverOnRouteChange(pendingLiveEvent, "session", "sess_gen1");
    expect(pendingLiveEvent).toBeNull();
    expect(resolveSessionPropSyncAction("sess_gen1", activeStreamSessionId)).toBe("clean_reset");
    activeStreamSessionId = "sess_gen1";
    lastProcessedKey = "";

    const afterBackNav = evaluateLiveRolloverEvent({
      event: pendingLiveEvent,
      activeStreamSessionId,
      lastProcessedKey,
    });
    expect(afterBackNav).toEqual({ action: "ignore" });
    expect(activeStreamSessionId).toBe("sess_gen1");

    // 4. Duplicate WS session_rolled_over arriving after sendTurnPrompt already moved to Gen#2 is consumed cleanly
    const dupAfterTurnReceipt = evaluateLiveRolloverEvent({
      event: liveEv,
      activeStreamSessionId: "sess_gen2",
      lastProcessedKey: "sess_gen1->sess_gen2",
    });
    expect(dupAfterTurnReceipt).toEqual({ action: "consume_only" });

    // 5. Verify App.tsx (+ hooks/layout) and ConversationStage.tsx (+ conversation/) wiring
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const appSrc = readAppBundle(srcRoot);
    const stageSrc = readConversationStageBundle(srcRoot);
    expect(appSrc).toContain("const handleConsumeLiveRollover = useCallback(");
    expect(appSrc).toContain("onConsumeLiveRollover={cockpit.handleConsumeLiveRollover}");
    expect(appSrc).toContain("onConsumeLiveRollover={handleStageConsumeLiveRollover}");
    expect(appSrc).toContain("retainLiveRolloverOnRouteChange(prevEv, route.kind, routeSessionId)");
    expect(appSrc).not.toContain("prevEv.fromSessionId === routeSessionId");
    expect(stageSrc).toContain("onConsumeLiveRollover?: () => void;");
    expect(stageSrc).toContain("onConsumeLiveRollover?.();");
  });

  it("v0.7.2 FE-R2-P1-1: jumping Gen#1 -> Gen#3 via「回到最新段」performs clean reset and never fabricates a fake sess_1 -> sess_3 divider skipping Gen#2", () => {
    // Jumping from Gen#1 to Gen#3 (or any other segment in the same lane) MUST cleanly reset state
    // so ConversationStage fetches the true rolloverChain [Gen#1, Gen#2, Gen#3] instead of calling
    // performSeamlessRolloverHandoff({ fromSessionId: "sess_1", toSessionId: "sess_3" }).
    expect(resolveSessionPropSyncAction("sess_3", "sess_1")).toBe("clean_reset");
    expect(resolveSessionPropSyncAction("sess_2", "sess_1")).toBe("clean_reset");
    expect(resolveSessionPropSyncAction("sess_1", "sess_3")).toBe("clean_reset");
    // Only exact post-rollover catch-up where activeStreamSessionId already equals incoming session.id preserves stitched history
    expect(resolveSessionPropSyncAction("sess_3", "sess_3")).toBe("preserve_stitched");

    // Verify the buggy `isForwardRolloverInSameLane` heuristic has been completely removed
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const stageSrc = readConversationStageBundle(srcRoot);
    expect(stageSrc).not.toContain("isForwardRolloverInSameLane");
    expect(stageSrc).toContain("resolveSessionPropSyncAction(session.id, activeStreamSessionIdRef.current)");
  });

  it("v0.7.2 FE-R2-P1-3: aborting RightInspector trace load before completion resets loadedTraceRoot & loading so switching back retries cleanly", () => {
    // 1. User enters「委派协作」tab (loadedTraceRoot="sess_root", completedTraceRoot=null) and quickly switches away
    //    before /api/v1/traces/sess_root completes -> MUST clear loadedTraceRoot & traceLoading!
    const abortedInitial = resolveTraceAbortRecovery({
      abortedRootId: "sess_root",
      loadedTraceRoot: "sess_root",
      completedTraceRoot: null,
      hasActiveReplacementFetch: false,
    });
    expect(abortedInitial).toEqual({
      nextLoadedTraceRoot: null,
      shouldResetLoading: true,
      shouldResetRefreshing: true,
    });

    // When user switches back to「委派协作」, loadedTraceRoot (null) !== "sess_root" -> triggers fresh initial load!
    expect(abortedInitial.nextLoadedTraceRoot !== "sess_root").toBe(true);

    // 2. If user already switched back and started a replacement fetch before the old request's `.finally()` fires,
    //    stale abort recovery MUST NOT clobber the active replacement fetch!
    const staleFinallyWithReplacement = resolveTraceAbortRecovery({
      abortedRootId: "sess_root",
      loadedTraceRoot: "sess_root",
      completedTraceRoot: null,
      hasActiveReplacementFetch: true,
    });
    expect(staleFinallyWithReplacement).toEqual({
      nextLoadedTraceRoot: "sess_root",
      shouldResetLoading: false,
      shouldResetRefreshing: false,
    });

    // 3. Aborting a background refresh after trace already completed preserves loadedTraceRoot & clears refreshing spinner
    const abortedBackgroundRefresh = resolveTraceAbortRecovery({
      abortedRootId: "sess_root",
      loadedTraceRoot: "sess_root",
      completedTraceRoot: "sess_root",
      hasActiveReplacementFetch: false,
    });
    expect(abortedBackgroundRefresh).toEqual({
      nextLoadedTraceRoot: "sess_root",
      shouldResetLoading: false,
      shouldResetRefreshing: true,
    });

    // 4. Verify RightInspector.tsx (+ inspector/) wires resolveTraceAbortRecovery in BOTH ac.signal.aborted and tab cleanup
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const inspectorSrc = readRightInspectorBundle(srcRoot);
    const recoveryCalls = inspectorSrc.match(/resolveTraceAbortRecovery\(/g) ?? [];
    expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);
    expect(inspectorSrc).toContain("if (ac.signal.aborted)");
    expect(inspectorSrc).toContain("completedTraceRootRef.current = rootId;");
  });

  it("v0.7.2 FE-R2-P1-2 / FE-R2-P1-4 / P2 Visual: responsive RightInspector maximized grids, unified Sankey total, stripped [OPTIONS:], legacy -- water-level, and compact topbar title", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const stageSrc = readConversationStageBundle(srcRoot);
    const inspectorSrc = readRightInspectorBundle(srcRoot);

    // 1. FE-R2-P1-2: RightInspector maximized upper & lower grids use responsive wrapping (never fixed 2-col overlap at 1024x680)
    const responsiveGridMatches =
      inspectorSrc.match(/repeat\(auto-fit, minmax\(min\(100%, 420px\), 1fr\)\)/g) ?? [];
    expect(responsiveGridMatches.length).toBeGreaterThanOrEqual(2);
    expect(inspectorSrc).not.toContain('gridTemplateColumns: "minmax(0, 1.05fr) minmax(0, 1.15fr)"');
    expect(inspectorSrc).not.toContain('gridTemplateColumns: "minmax(320px, 0.92fr) minmax(0, 1.35fr)"');

    // 2. FE-R2-P1-4: RightInspector maximized Sankey card top-right total matches computeTokenSankeyFlowTotal with (含模型输出)
    expect(inspectorSrc).toContain("computeTokenSankeyFlowTotal(trace, metric)");
    expect(inspectorSrc).toContain("(含模型输出)");

    // 3. P2 #2 (RightInspector): delegation execution stream strips trailing [OPTIONS: ...] via extractQuickReplyOptions
    expect(inspectorSrc).toContain("extractQuickReplyOptions(t.assistantFinal.finalText)");
    const previewCleaned = extractQuickReplyOptions(
      "子任务排查完成，所有测试已通过。\n\n[OPTIONS: 合并分支 | 继续补充用例]",
    );
    expect(previewCleaned.cleanedMarkdown).toBe("子任务排查完成，所有测试已通过。");
    expect(previewCleaned.options).toEqual(["合并分支", "继续补充用例"]);

    // 4. P2 #1 (ConversationStage): legacy migrated sessions with peak=0 & historical tokens show `--` + tooltip
    const legacyUnknown = computeContextWaterLevel(0, 200_000, {
      totalInputTokens: 420_000,
      lastTurnInputTokens: 0,
    });
    expect(legacyUnknown.unknown).toBe(true);
    const brandNew = computeContextWaterLevel(0, 200_000, {
      totalInputTokens: 0,
      lastTurnInputTokens: 0,
    });
    expect(brandNew.unknown).toBe(false);
    expect(stageSrc).toContain('contextWaterLevel.unknown ? "--" : `${contextWaterLevel.pct}%`');
    expect(stageSrc).toContain("历史会话暂无单步峰值记录");

    // 5. P2 #2 (ConversationStage): topbar title button hugs text cleanly without stretching gap before ↻N rollover badge
    const titleBtnIdx = stageSrc.indexOf('className="nous-chat-topbar-title"');
    expect(titleBtnIdx).toBeGreaterThan(-1);
    const titleBtnEnd = stageSrc.indexOf("</button>", titleBtnIdx);
    expect(titleBtnEnd).toBeGreaterThan(titleBtnIdx);
    const titleBtnSlice = stageSrc.slice(titleBtnIdx, titleBtnEnd);
    expect(titleBtnSlice).toContain('flex: "0 1 auto"');
    expect(titleBtnSlice).toContain("minWidth: 72");
    expect(titleBtnSlice).toContain("minWidth: 0");
  });

  it("v0.7.2 [R3-P1-2]: classifyDurableWsEvent forwards workstreamId and triggers workstream refresh on usage and plan_update", () => {
    const usageBound = classifyDurableWsEvent({
      kind: "usage",
      sessionId: "sess_1",
      workstreamId: "ws_1",
    });
    expect(usageBound).toEqual({
      scopes: ["sessions", "workstreams", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: true,
      workstreamId: "ws_1",
    });

    const usageUnbound = classifyDurableWsEvent({
      kind: "usage",
      sessionId: "sess_1",
    });
    expect(usageUnbound).toEqual({
      scopes: ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });

    const planBound = classifyDurableWsEvent({
      kind: "plan_update",
      sessionId: "sess_1",
      workstreamId: "ws_1",
    });
    expect(planBound).toEqual({
      scopes: ["sessions", "workstreams"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: true,
      workstreamId: "ws_1",
    });

    const planUnbound = classifyDurableWsEvent({
      kind: "plan_update",
      sessionId: "sess_1",
    });
    expect(planUnbound).toEqual({
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });

  // =========================================================================
  // v0.7.3 Part A: Rollback UX, Partial-Failure Recovery & Pagination Guards
  // =========================================================================

  it("v0.7.3 Part A: buildRollbackResendPlan builds chat-only payloads & 3-way confirmation copy for non-worktree and worktree sessions", () => {
    // 1. Non-worktree Turn 1 -> targetTurnIndex=0 only (NO refName, NO worktreePath), pure chat-only copy
    const nonWtTurn1 = buildRollbackResendPlan({
      turnIndex: 1,
      nextPrompt: "重新梳理方案",
      actionLabel: "重试",
      worktreePath: null,
    });
    expect(nonWtTurn1.mode).toBe("chat_only");
    expect(nonWtTurn1.hasWorktree).toBe(false);
    expect(nonWtTurn1.targetTurnIndex).toBe(0);
    expect(nonWtTurn1.targetRefName).toBeUndefined();
    expect(nonWtTurn1.payload).toEqual({ targetTurnIndex: 0 });
    expect("refName" in nonWtTurn1.payload).toBe(false);
    expect("worktreePath" in nonWtTurn1.payload).toBe(false);
    expect(nonWtTurn1.confirm.description).toContain("会话初始状态（将撤销第 1 轮起的对话记录）");
    expect(nonWtTurn1.confirm.description).not.toContain("HEAD");
    expect(nonWtTurn1.confirm.description).not.toContain("代码");
    expect(nonWtTurn1.confirm.description).not.toContain("Git");

    // 2. Non-worktree (whitespace worktreePath) Turn 2 -> targetTurnIndex=1 only, ignores any stale refName
    const nonWtTurn2 = buildRollbackResendPlan({
      turnIndex: 2,
      nextPrompt: "补充边界条件",
      actionLabel: "编辑重发",
      worktreePath: "   ",
      prevTurnCheckpointRefName: "refs/agentos/checkpoints/sess_1/turn/1",
    });
    expect(nonWtTurn2.mode).toBe("chat_only");
    expect(nonWtTurn2.hasWorktree).toBe(false);
    expect(nonWtTurn2.targetTurnIndex).toBe(1);
    expect(nonWtTurn2.targetRefName).toBeUndefined();
    expect(nonWtTurn2.payload).toEqual({ targetTurnIndex: 1 });
    expect("refName" in nonWtTurn2.payload).toBe(false);
    expect("worktreePath" in nonWtTurn2.payload).toBe(false);
    expect(nonWtTurn2.confirm.description).toContain("第 1 轮结束状态（将撤销第 2 轮及之后的对话）");
    expect(nonWtTurn2.confirm.description).not.toContain("HEAD");
    expect(nonWtTurn2.confirm.description).not.toContain("代码");

    // 3. Worktree Turn 1 -> attaches worktreePath + refName="HEAD" and Git + chat copy
    const wtTurn1 = buildRollbackResendPlan({
      turnIndex: 1,
      nextPrompt: "初始化仓库结构",
      actionLabel: "重试",
      worktreePath: " /repo/worktrees/wt-1 ",
    });
    expect(wtTurn1.mode).toBe("worktree_with_checkpoint");
    expect(wtTurn1.hasWorktree).toBe(true);
    expect(wtTurn1.targetRefName).toBe("HEAD");
    expect(wtTurn1.payload).toEqual({
      targetTurnIndex: 0,
      refName: "HEAD",
      worktreePath: "/repo/worktrees/wt-1",
    });
    expect(wtTurn1.confirm.description).toContain("Git 工作区");
    expect(wtTurn1.confirm.description).toContain("初始 HEAD 基线");

    // 4. Worktree Turn 2 WITH checkpoint -> attaches worktreePath + checkpoint refName and Git + chat copy
    const wtTurn2WithCp = buildRollbackResendPlan({
      turnIndex: 2,
      nextPrompt: "继续实现测试",
      actionLabel: "编辑重发",
      worktreePath: "/repo/worktrees/wt-1",
      prevTurnCheckpointRefName: "refs/agentos/checkpoints/sess_wt/turn/1",
    });
    expect(wtTurn2WithCp.mode).toBe("worktree_with_checkpoint");
    expect(wtTurn2WithCp.payload).toEqual({
      targetTurnIndex: 1,
      refName: "refs/agentos/checkpoints/sess_wt/turn/1",
      worktreePath: "/repo/worktrees/wt-1",
    });
    expect(wtTurn2WithCp.confirm.description).toContain("Git 工作区");
    expect(wtTurn2WithCp.confirm.description).toContain("第 1 轮结束状态");

    // 5. Worktree Turn 2 WITHOUT checkpoint -> omits refName and warns workspace files remain unchanged
    const wtTurn2NoCp = buildRollbackResendPlan({
      turnIndex: 2,
      nextPrompt: "重新分析报错",
      actionLabel: "重试",
      worktreePath: "/repo/worktrees/wt-1",
      prevTurnCheckpointRefName: undefined,
    });
    expect(wtTurn2NoCp.mode).toBe("worktree_missing_checkpoint");
    expect(wtTurn2NoCp.hasWorktree).toBe(true);
    expect(wtTurn2NoCp.targetRefName).toBeUndefined();
    expect(wtTurn2NoCp.payload).toEqual({
      targetTurnIndex: 1,
      worktreePath: "/repo/worktrees/wt-1",
    });
    expect("refName" in wtTurn2NoCp.payload).toBe(false);
    expect(wtTurn2NoCp.confirm.description).toContain("第 1 轮无代码快照");
    expect(wtTurn2NoCp.confirm.description).toContain("仅回滚对话");
    expect(wtTurn2NoCp.confirm.description).toContain("工作区文件保持不变");

    // 6. Explicit awaiting_approval note when sessionStatus is awaiting_approval
    const awaitingPlan = buildRollbackResendPlan({
      turnIndex: 2,
      nextPrompt: "改用安全命令",
      actionLabel: "编辑重发",
      worktreePath: null,
      sessionStatus: "awaiting_approval",
    });
    expect(awaitingPlan.confirm.description).toContain("待处理的高危操作审批将被自动取消");
  });

  it("v0.7.3 Part A: executeRollbackAndResend preserves editingTurn on rollback error, recovers draft/optimisticMsg on resend error, forwards attachments, and tailors no_checkpoint_for_turn toast", async () => {
    const sampleArtifacts: UploadedArtifactRef[] = [
      {
        artifactId: "art_img_1",
        mime: "image/png",
        byteSize: 2048,
        sha256: "a".repeat(64),
        filename: "error-screenshot.png",
      },
    ];

    // Case 1: /rollback fails -> editingTurn MUST stay intact, sendPrompt is never called, error toast shown
    {
      let editingTurn: { turnIndex: number; text: string } | null = {
        turnIndex: 2,
        text: "修正后的编辑内容",
      };
      let optimisticMsg: { text: string } | null = null;
      let loadedEarlier = true;
      let refreshCount = 0;
      let composerDraft = "";
      const successToasts: string[] = [];
      const errorToasts: string[] = [];
      const sendPromptMock = vi.fn(async () => {
        optimisticMsg = { text: "should not run" };
      });

      const outcome = await executeRollbackAndResend({
        targetTurnIndex: 1,
        cleanPrompt: "修正后的编辑内容",
        actionLabel: "编辑重发",
        artifacts: sampleArtifacts,
        performRollback: async () => {
          throw new Error("NODE_OFFLINE: 目标节点离线");
        },
        sendPrompt: sendPromptMock,
        onRollbackSucceeded: () => {
          editingTurn = null;
          loadedEarlier = false;
        },
        onResendFailedAfterRollback: (draft) => {
          optimisticMsg = null;
          loadedEarlier = false;
          refreshCount += 1;
          composerDraft = draft;
        },
        onSuccessToast: (m) => successToasts.push(m),
        onErrorToast: (m) => errorToasts.push(m),
      });

      expect(outcome).toEqual({ rolledBack: false, resent: false });
      expect(editingTurn).toEqual({ turnIndex: 2, text: "修正后的编辑内容" });
      expect(loadedEarlier).toBe(true);
      expect(sendPromptMock).not.toHaveBeenCalled();
      expect(optimisticMsg).toBeNull();
      expect(refreshCount).toBe(0);
      expect(composerDraft).toBe("");
      expect(successToasts).toEqual([]);
      expect(errorToasts).toEqual(["NODE_OFFLINE: 目标节点离线"]);
    }

    // Case 2: /rollback succeeds, then sendTurnPrompt fails -> clears editingTurn, clears optimisticMsg, resets loadedEarlier, refreshes, restores draft & attachments
    {
      let editingTurn: { turnIndex: number; text: string } | null = {
        turnIndex: 2,
        text: "需要重发的重要内容",
      };
      let optimisticMsg: { text: string } | null = null;
      let loadedEarlier = true;
      let refreshCount = 0;
      let composerDraft = "";
      let restoredArtifacts: typeof sampleArtifacts = [];
      const successToasts: string[] = [];
      const errorToasts: string[] = [];

      const outcome = await executeRollbackAndResend({
        targetTurnIndex: 1,
        cleanPrompt: "需要重发的重要内容",
        actionLabel: "编辑重发",
        artifacts: sampleArtifacts,
        performRollback: async () => ({
          ok: true,
          restored: { skipped: true, reason: "no_worktree", restoredFiles: 0 },
        }),
        sendPrompt: async (promptText) => {
          optimisticMsg = { text: promptText };
          throw new Error("HTTP 502 Bad Gateway");
        },
        onRollbackSucceeded: () => {
          editingTurn = null;
          loadedEarlier = false;
        },
        onResendFailedAfterRollback: (draft, arts) => {
          optimisticMsg = null;
          loadedEarlier = false;
          refreshCount += 1;
          composerDraft = draft;
          restoredArtifacts = arts;
        },
        onSuccessToast: (m) => successToasts.push(m),
        onErrorToast: (m) => errorToasts.push(m),
      });

      expect(outcome).toEqual({ rolledBack: true, resent: false });
      expect(editingTurn).toBeNull();
      expect(optimisticMsg).toBeNull();
      expect(loadedEarlier).toBe(false);
      expect(refreshCount).toBe(1);
      expect(composerDraft).toBe("需要重发的重要内容");
      expect(restoredArtifacts).toEqual(sampleArtifacts);
      expect(successToasts).toEqual([]);
      expect(errorToasts).toHaveLength(1);
      expect(errorToasts[0]).toContain("已回退至第 1 轮，但重发失败，内容已保留在输入框");
      expect(errorToasts[0]).toContain("HTTP 502 Bad Gateway");
    }

    // Case 3: /rollback succeeds with no_checkpoint_for_turn and Retry forwards attachments cleanly
    {
      const sentCalls: Array<{ text: string; artifacts: typeof sampleArtifacts }> = [];
      const successToasts: string[] = [];
      const errorToasts: string[] = [];
      let loadedEarlier = true;

      const outcome = await executeRollbackAndResend({
        targetTurnIndex: 1,
        cleanPrompt: "请根据截图排查问题",
        actionLabel: "重试",
        artifacts: sampleArtifacts,
        performRollback: async () => ({
          ok: true,
          restored: { skipped: true, reason: "no_checkpoint_for_turn", restoredFiles: 0 },
        }),
        sendPrompt: async (text, artifacts) => {
          sentCalls.push({ text, artifacts });
        },
        onRollbackSucceeded: () => {
          loadedEarlier = false;
        },
        onResendFailedAfterRollback: () => {
          throw new Error("should not be invoked on success");
        },
        onSuccessToast: (m) => successToasts.push(m),
        onErrorToast: (m) => errorToasts.push(m),
      });

      expect(outcome).toEqual({ rolledBack: true, resent: true });
      expect(loadedEarlier).toBe(false);
      expect(sentCalls).toEqual([{ text: "请根据截图排查问题", artifacts: sampleArtifacts }]);
      expect(errorToasts).toEqual([]);
      expect(successToasts).toHaveLength(1);
      expect(successToasts[0]).toContain("已回退对话至第 1 轮并重新执行");
      expect(successToasts[0]).toContain("无代码快照");
      expect(successToasts[0]).toContain("工作区文件保持不变");
    }
  });

  it("v0.7.3 Part A: mergeReloadedSessionEvents drops stale paginated history on newer rollback while preserving normal pagination, and ConversationStage wires guards & attachment forwarding", () => {
    const mkEvt = (seq: number, kind: string, turnIndex: number) => ({
      seq,
      eventId: `ev_${seq}`,
      sessionId: "sess_rb_page",
      turnIndex,
      generation: 1,
      kind,
      payload: {},
      createdAt: seq * 1000,
    });

    // 1. Normal pagination reload without rollback preserves older loaded events
    const prevPaginated = [mkEvt(1, "user_msg", 1), mkEvt(2, "assistant_final", 1), mkEvt(3, "user_msg", 2)];
    const normalIncoming = [mkEvt(3, "user_msg", 2), mkEvt(4, "assistant_final", 2)];
    const mergedNormal = mergeReloadedSessionEvents(prevPaginated, normalIncoming, true);
    expect(mergedNormal.resetLoadedEarlier).toBe(false);
    expect(mergedNormal.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    // 2. Incoming contains a newer rollback event -> resets loadedEarlier and replaces events cleanly (no stale preservedOlder!)
    const rollbackIncoming = [
      mkEvt(5, "rollback", 1),
      mkEvt(6, "user_msg", 2),
    ];
    const mergedAfterRollback = mergeReloadedSessionEvents(prevPaginated, rollbackIncoming, true);
    expect(mergedAfterRollback.resetLoadedEarlier).toBe(true);
    expect(mergedAfterRollback.events.map((e) => e.seq)).toEqual([5, 6]);

    // 3. Subsequent normal reload after an already-seen rollback seq preserves pagination
    const prevWithSeenRollback = [mkEvt(1, "user_msg", 1), mkEvt(5, "rollback", 1), mkEvt(6, "user_msg", 2)];
    const nextTurnIncoming = [mkEvt(6, "user_msg", 2), mkEvt(7, "assistant_final", 2)];
    const mergedAfterSeenRollback = mergeReloadedSessionEvents(prevWithSeenRollback, nextTurnIncoming, true);
    expect(mergedAfterSeenRollback.resetLoadedEarlier).toBe(false);
    expect(mergedAfterSeenRollback.events.map((e) => e.seq)).toEqual([1, 5, 6, 7]);

    // 4. Disable guard helper includes awaiting_approval alongside running and checkpointing
    expect(isSessionTurnActive("running")).toBe(true);
    expect(isSessionTurnActive("checkpointing")).toBe(true);
    expect(isSessionTurnActive("awaiting_approval")).toBe(true);
    expect(isSessionTurnActive("idle")).toBe(false);
    expect(isSessionTurnActive("paused")).toBe(false);
    expect(isSessionTurnActive("closed")).toBe(false);

    // 5. Static wiring checks on ConversationStage (+ conversation/) for Part A invariants
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const stageSrc = readConversationStageBundle(srcRoot);
    expect(stageSrc).toContain("isSessionTurnActive(session.status)");
    expect(stageSrc).toContain("mergeReloadedSessionEvents(");
    expect(stageSrc).toContain("buildRollbackResendPlan(");
    expect(stageSrc).toContain("executeRollbackAndResend(");
    expect(stageSrc).toContain("disabled={rollingBackTurn !== null || isRunning || sending}");
    expect(stageSrc).toContain("onRollbackAndResend: actions.handleRollbackAndResend");

    // Every JSX Retry/Re-execute call site of onRollbackAndResend MUST pass turn.userEvent?.artifacts
    // (Edit-from-Here now submits through ConversationComposer rollback-edit mode with edited artifactRefs)
    const callSiteMatches = [...stageSrc.matchAll(/void onRollbackAndResend\([\s\S]*?\)/g)];
    expect(callSiteMatches).toHaveLength(3);
    for (const m of callSiteMatches) {
      expect(m[0]).toContain("turn.userEvent?.artifacts");
    }

    // handleRollbackAndResend MUST NOT clear editingTurn before rollback succeeds, and MUST restore draft + clear optimisticMsg on partial failure
    const fnStart = stageSrc.indexOf("async function handleRollbackAndResend(");
    const fnEnd = stageSrc.indexOf("async function handleCopyText(", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const fnBody = stageSrc.slice(fnStart, fnEnd);
    const execPos = fnBody.indexOf("executeRollbackAndResend(");
    const clearEditPos = fnBody.indexOf("setEditingTurn(null)");
    expect(execPos).toBeGreaterThan(-1);
    expect(clearEditPos).toBeGreaterThan(execPos);
    expect(fnBody).toContain("onRollbackSucceeded:");
    expect(fnBody).toContain("onResendFailedAfterRollback:");
    expect(fnBody).toContain("setOptimisticMsg(null);");
    expect(fnBody).toContain("setPromptProgrammatically(draftPrompt);");
    expect(fnBody).toContain("onRefresh();");
  });

  // =========================================================================
  // v0.7.3 PR-2: Browser Takeover Center & Cross-OS UX Tests
  // =========================================================================

  it("v0.7.3 PR-2: routeToHash / hashToRoute / routesEqual round-trip deep-link browser query params & classifyDurableWsEvent handles takeover events", () => {
    const deepRoute: MainRoute = {
      kind: "browser",
      nodeId: "node_mac_1",
      profileId: "work-sso",
      leaseId: "lease_42",
      takeoverId: "tk_99",
      mode: "interactive",
    };
    const serialized = routeToHash(deepRoute);
    expect(serialized).toBe(
      "#/browser?node=node_mac_1&profile=work-sso&lease=lease_42&takeover=tk_99&mode=interactive",
    );
    expect(hashToRoute(serialized)).toEqual(deepRoute);

    // Partial & spectate params round-trip cleanly; invalid mode is ignored safely
    const spectateRoute: MainRoute = {
      kind: "browser",
      nodeId: "node_win",
      profileId: "corp",
      mode: "spectate",
    };
    expect(hashToRoute(routeToHash(spectateRoute))).toEqual(spectateRoute);
    expect(hashToRoute("#/browser?node=n1&mode=invalid")).toEqual({
      kind: "browser",
      nodeId: "n1",
    });
    expect(hashToRoute("#/browser")).toEqual({ kind: "browser" });

    // routesEqual distinguishes every deep-link field so clicking a new takeover while already on #/browser switches immediately
    expect(routesEqual(deepRoute, { ...deepRoute })).toBe(true);
    expect(routesEqual(deepRoute, { ...deepRoute, nodeId: "node_linux_2" })).toBe(false);
    expect(routesEqual(deepRoute, { ...deepRoute, profileId: "other-sso" })).toBe(false);
    expect(routesEqual(deepRoute, { ...deepRoute, leaseId: "lease_43" })).toBe(false);
    expect(routesEqual(deepRoute, { ...deepRoute, takeoverId: "tk_100" })).toBe(false);
    expect(routesEqual(deepRoute, { ...deepRoute, mode: "spectate" })).toBe(false);
    expect(routesEqual({ kind: "browser" }, deepRoute)).toBe(false);

    // Durable WS event classification for browser takeover & nodes_updated
    for (const kind of [
      "browser_takeover_req",
      "browser_takeover_res",
      "browser_takeovers_updated",
    ]) {
      const cls = classifyDurableWsEvent({ kind, sessionId: "sess_1" });
      expect(cls.scopes).toEqual(["inbox", "sessions"]);
      expect(cls.incrementEventTick).toBe(true);
    }
    const nodesCls = classifyDurableWsEvent({ kind: "nodes_updated" });
    expect(nodesCls.scopes).toEqual(["nodes", "inbox"]);
  });

  it("v0.7.3 PR-2: cross-OS keyboard/modifier mapping, CJK IME 50ms Enter guard, native paste pass-through, URL scheme guard & lease ownership rules", () => {
    // 1. CDP modifier bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8)
    expect(
      computeCdpModifiers({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe(CDP_MODIFIER_ALT);
    expect(
      computeCdpModifiers({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: false }),
    ).toBe(CDP_MODIFIER_CTRL);
    expect(
      computeCdpModifiers({ altKey: false, ctrlKey: false, metaKey: true, shiftKey: false }),
    ).toBe(CDP_MODIFIER_META);
    expect(
      computeCdpModifiers({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: true }),
    ).toBe(CDP_MODIFIER_SHIFT);
    expect(
      computeCdpModifiers({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }),
    ).toBe(15);

    const baseKey = {
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
    };

    // 2. macOS -> Linux/Windows primary editing chords remap Meta -> Ctrl (no darwin commands)
    const macToLinuxSelectAll = mapRemoteKeyboardEvent(
      { ...baseKey, key: "a", code: "KeyA", metaKey: true },
      { localPlatform: "darwin", remotePlatform: "linux" },
    );
    expect(macToLinuxSelectAll.action).toBe("send_key_events");
    if (macToLinuxSelectAll.action === "send_key_events") {
      expect(macToLinuxSelectAll.events[0]?.modifiers).toBe(CDP_MODIFIER_CTRL);
      expect(macToLinuxSelectAll.events[0]?.commands).toBeUndefined();
      expect(macToLinuxSelectAll.events[0]?.windowsVirtualKeyCode).toBe(65);
    }

    // 3. Windows/Linux -> macOS primary editing chords remap Ctrl -> Meta + attach remote macOS CDP `commands`
    const winToMacUndo = mapRemoteKeyboardEvent(
      { ...baseKey, key: "z", code: "KeyZ", ctrlKey: true },
      { localPlatform: "win32", remotePlatform: "darwin" },
    );
    expect(winToMacUndo.action).toBe("send_key_events");
    if (winToMacUndo.action === "send_key_events") {
      expect(winToMacUndo.events[0]?.modifiers).toBe(CDP_MODIFIER_META);
      expect(winToMacUndo.events[0]?.commands).toEqual(["undo"]);
    }

    const winToMacRedo = mapRemoteKeyboardEvent(
      { ...baseKey, key: "y", code: "KeyY", ctrlKey: true },
      { localPlatform: "win32", remotePlatform: "darwin" },
    );
    expect(winToMacRedo.action).toBe("send_key_events");
    if (winToMacRedo.action === "send_key_events") {
      expect(winToMacRedo.events[0]?.key).toBe("Z");
      expect(winToMacRedo.events[0]?.modifiers).toBe(CDP_MODIFIER_META | CDP_MODIFIER_SHIFT);
      expect(winToMacRedo.events[0]?.commands).toEqual(["redo"]);
    }

    const macToMacSelectAll = mapRemoteKeyboardEvent(
      { ...baseKey, key: "a", code: "KeyA", metaKey: true },
      { localPlatform: "darwin", remotePlatform: "darwin" },
    );
    expect(macToMacSelectAll.action).toBe("send_key_events");
    if (macToMacSelectAll.action === "send_key_events") {
      expect(macToMacSelectAll.events[0]?.commands).toEqual(["selectAll"]);
    }

    // 4. Cmd/Ctrl+V MUST allow native paste so hidden <input onPaste> fires without permission popups
    expect(
      mapRemoteKeyboardEvent(
        { ...baseKey, key: "v", code: "KeyV", metaKey: true },
        { localPlatform: "darwin", remotePlatform: "linux" },
      ),
    ).toEqual({ action: "allow_native_paste" });
    expect(
      mapRemoteKeyboardEvent(
        { ...baseKey, key: "v", code: "KeyV", ctrlKey: true },
        { localPlatform: "win32", remotePlatform: "darwin" },
      ),
    ).toEqual({ action: "allow_native_paste" });

    // 5. CJK IME & Safari/WKWebView 50ms post-compositionend Enter guards
    expect(
      mapRemoteKeyboardEvent(
        { ...baseKey, key: "Enter", code: "Enter", isComposing: true },
        { localPlatform: "darwin", remotePlatform: "linux" },
      ),
    ).toEqual({ action: "ignore" });
    expect(
      mapRemoteKeyboardEvent(
        { ...baseKey, key: "Process", code: "KeyA", keyCode: 229 },
        { localPlatform: "win32", remotePlatform: "linux" },
      ),
    ).toEqual({ action: "ignore" });
    expect(
      mapRemoteKeyboardEvent(
        { ...baseKey, key: "Enter", code: "Enter" },
        { localPlatform: "darwin", remotePlatform: "linux", msSinceCompositionEnd: 24 },
      ),
    ).toEqual({ action: "ignore" });
    const enterAfterGuard = mapRemoteKeyboardEvent(
      { ...baseKey, key: "Enter", code: "Enter" },
      { localPlatform: "darwin", remotePlatform: "linux", msSinceCompositionEnd: 80 },
    );
    expect(enterAfterGuard.action).toBe("send_key_events");

    // 6. Special editing/navigation keys (Delete, Home, End, PageUp, PageDown, Space, Shift+Tab)
    const shiftTab = mapRemoteKeyboardEvent(
      { ...baseKey, key: "Tab", code: "Tab", shiftKey: true },
      { localPlatform: "linux", remotePlatform: "linux" },
    );
    expect(shiftTab.action).toBe("send_key_events");
    if (shiftTab.action === "send_key_events") {
      expect(shiftTab.events[0]?.windowsVirtualKeyCode).toBe(9);
      expect(shiftTab.events[0]?.modifiers).toBe(CDP_MODIFIER_SHIFT);
    }
    const delKey = mapRemoteKeyboardEvent(
      { ...baseKey, key: "Delete", code: "Delete" },
      { localPlatform: "linux", remotePlatform: "linux" },
    );
    expect(delKey.action).toBe("send_key_events");
    if (delKey.action === "send_key_events") {
      expect(delKey.events[0]?.windowsVirtualKeyCode).toBe(46);
    }

    // 7. URL bar scheme guard: strictly rejects dangerous schemes & normalizes bare hosts to https://
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "file:///etc/passwd",
      "chrome://settings",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      const res = normalizeBrowserNavigateUrl(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("DISALLOWED_SCHEME");
    }
    expect(normalizeBrowserNavigateUrl("")).toMatchObject({ ok: false, code: "EMPTY" });
    expect(normalizeBrowserNavigateUrl("sso.example.com/login")).toEqual({
      ok: true,
      url: "https://sso.example.com/login",
    });
    expect(normalizeBrowserNavigateUrl("localhost:3000/dashboard")).toEqual({
      ok: true,
      url: "https://localhost:3000/dashboard",
    });
    expect(normalizeBrowserNavigateUrl("http://192.168.1.10:8080/sso")).toEqual({
      ok: true,
      url: "http://192.168.1.10:8080/sso",
    });

    // 8. Lease ownership unmount rule & default stream mode per tab
    expect(shouldReleaseLeaseOnUnmount("human_ad_hoc")).toBe(true);
    expect(shouldReleaseLeaseOnUnmount("bot_takeover")).toBe(false);
    expect(shouldReleaseLeaseOnUnmount("bot_spectate")).toBe(false);
    expect(shouldReleaseLeaseOnUnmount(null)).toBe(false);
    expect(shouldReleaseLeaseOnUnmount(undefined)).toBe(false);

    // Externally supplied deep-link leaseIds MUST NEVER be tagged human_ad_hoc (never released on unmount/switch)
    expect(resolveInboundDeepLinkLeaseOwnership("spectate")).toBe("bot_spectate");
    expect(resolveInboundDeepLinkLeaseOwnership("interactive")).toBe("bot_takeover");
    expect(shouldReleaseLeaseOnUnmount(resolveInboundDeepLinkLeaseOwnership("spectate"))).toBe(false);
    expect(shouldReleaseLeaseOnUnmount(resolveInboundDeepLinkLeaseOwnership("interactive"))).toBe(false);

    expect(resolveDefaultStreamModeForTab({ owner: "bot", paused: false, leaseId: "l1" })).toBe(
      "spectate",
    );
    expect(resolveDefaultStreamModeForTab({ owner: "bot", paused: true, leaseId: "l1" })).toBe(
      "interactive",
    );
    expect(
      resolveDefaultStreamModeForTab({ owner: "bot", paused: false, leaseId: "l1" }, "l1"),
    ).toBe("interactive");
    expect(resolveDefaultStreamModeForTab({ owner: "human", leaseId: "l2" })).toBe("interactive");

    // 9. OS-specific CLI fallback commands
    expect(getBrowserInstallCliCommand("linux").command).toContain("npx agent-browser install --with-deps");
    expect(getBrowserInstallCliCommand("win32").command).toContain("bootstrap-nous-node.ps1");
  });

  it("v0.7.3 PR-2: chat-stream parses browser_takeover_req and browser_takeover_res into TurnTakeoverItem and settles on cancel", () => {
    const events = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: "sess_tk",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "请帮我打开内部看板" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "ev_tk_req",
        sessionId: "sess_tk",
        turnIndex: 1,
        generation: 1,
        kind: "browser_takeover_req",
        payload: {
          takeoverId: "tk_001",
          nodeId: "node_a",
          profileId: "work-sso",
          leaseId: "lease_7",
          origin: "bot_request",
          status: "waiting_human",
          reason: "需要完成企业 SSO 二次认证",
          hintUrl: "https://sso.example.com/mfa",
          screenshotArtifactId: "art_snap_7",
        },
        createdAt: 2000,
      },
      {
        seq: 3,
        eventId: "ev_tk_res",
        sessionId: "sess_tk",
        turnIndex: 1,
        generation: 1,
        kind: "browser_takeover_res",
        payload: {
          takeoverId: "tk_001",
          status: "completed",
          resolvedBy: "owner",
          resolvedUrl: "https://dash.example.com/home",
          ssoStatus: "healthy",
          resolutionNote: "已完成扫码登录",
        },
        createdAt: 5000,
      },
      {
        seq: 4,
        eventId: "ev_u2",
        sessionId: "sess_tk",
        turnIndex: 2,
        generation: 1,
        kind: "user_msg",
        payload: { text: "继续第二项任务" },
        createdAt: 6000,
      },
      {
        seq: 5,
        eventId: "ev_tk_req_2",
        sessionId: "sess_tk",
        turnIndex: 2,
        generation: 1,
        kind: "browser_takeover_req",
        payload: {
          takeoverId: "tk_002",
          nodeId: "node_a",
          profileId: "work-sso",
          reason: "需要滑块验证",
        },
        createdAt: 7000,
      },
      {
        seq: 6,
        eventId: "ev_cancel_2",
        sessionId: "sess_tk",
        turnIndex: 2,
        generation: 1,
        kind: "cancelled",
        payload: {},
        createdAt: 8000,
      },
    ];

    const timeline = buildConversationTimeline(events, []);
    expect(timeline).toHaveLength(2);

    const tk1 = timeline[0]!.takeovers;
    expect(tk1).toHaveLength(1);
    expect(tk1[0]).toMatchObject({
      takeoverId: "tk_001",
      nodeId: "node_a",
      profileId: "work-sso",
      leaseId: "lease_7",
      status: "completed",
      reason: "需要完成企业 SSO 二次认证",
      hintUrl: "https://sso.example.com/mfa",
      screenshotArtifactId: "art_snap_7",
      resolvedBy: "owner",
      resolvedUrl: "https://dash.example.com/home",
      ssoStatus: "healthy",
      resolutionNote: "已完成扫码登录",
      createdAt: 2000,
      resolvedAt: 5000,
    });

    // Cancelled turn settles any open takeover item cleanly
    const tk2 = timeline[1]!.takeovers;
    expect(tk2).toHaveLength(1);
    expect(tk2[0]?.takeoverId).toBe("tk_002");
    expect(tk2[0]?.status).toBe("cancelled");
  });

  it("v0.7.3 PR-2: Tauri native menu & global keydown bypass active when data-browser-takeover-input=\"true\" is focused", () => {
    const fakeFocusedTrap = {
      getAttribute: (name: string) => (name === BROWSER_TAKEOVER_INPUT_ATTR ? "true" : null),
    };
    const fakeNormalInput = {
      getAttribute: () => null,
    };

    expect(isBrowserTakeoverInputFocused(fakeFocusedTrap)).toBe(true);
    expect(isBrowserTakeoverInputFocused(fakeNormalInput)).toBe(false);
    expect(isBrowserTakeoverInputFocused(null)).toBe(false);

    // Global keydown bypass
    expect(shouldBypassGlobalShortcutForBrowserTakeover(fakeFocusedTrap)).toBe(true);
    expect(shouldBypassGlobalShortcutForBrowserTakeover(fakeNormalInput)).toBe(false);

    // Native Tauri menu events bypassed while trap is focused — EXCEPT quit-requested!
    for (const action of [
      "open-command-palette",
      "toggle-sidebar",
      "reload-data",
      "toggle-inspector",
      "new-session",
      "open-settings",
    ]) {
      expect(shouldBypassNativeMenuActionForBrowserTakeover(action, fakeFocusedTrap)).toBe(true);
      expect(shouldBypassNativeMenuActionForBrowserTakeover(action, fakeNormalInput)).toBe(false);
    }
    expect(shouldBypassNativeMenuActionForBrowserTakeover("quit-requested", fakeFocusedTrap)).toBe(
      false,
    );

    // Static integration checks across App.tsx (+ hooks/layout) and BrowserTakeoverView.tsx
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const appSrc = readAppBundle(srcRoot);
    const browserSrc = readFileSync(join(srcRoot, "views", "BrowserTakeoverView.tsx"), "utf8");

    expect(appSrc).toContain("shouldBypassNativeMenuActionForBrowserTakeover(action, document.activeElement)");
    expect(appSrc).toContain("shouldBypassGlobalShortcutForBrowserTakeover(document.activeElement)");
    expect(browserSrc).toContain("data-browser-takeover-input={");
    expect(browserSrc).toContain('streaming && streamMode === "interactive" ? "true" : undefined');
    expect(browserSrc).toContain("tabIndex={-1}");
    expect(browserSrc).toContain('disabled={!streaming || streamMode !== "interactive"}');
    expect(browserSrc).toContain("onPaste=");
    expect(browserSrc).toContain("onTouchStart=");
    expect(browserSrc).toContain("if (wsRef.current !== ws) return;");
    expect(browserSrc).toContain("shouldReleaseLeaseOnUnmount(");
    expect(browserSrc).toContain("resolveInboundDeepLinkLeaseOwnership(");
    // Strictly ONLY the 2 ad-hoc POST /browser/lease creation sites (handleOpenProfile & handleNewTab) may assign ownership: "human_ad_hoc"
    expect(browserSrc.match(/ownership:\s*["']human_ad_hoc["']/g)).toHaveLength(2);
  });

  it("v0.7.5: resetMacOsCuaPermissions bridge & MacOsCuaPermissionPanel stale TCC reset / no-node guidance", async () => {
    const { resetMacOsCuaPermissions } = await import("./lib/tauri-bridge.js");

    // 1. Standard browser / non-Tauri fallback returns { ok: false, supported: false }
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    try {
      (globalThis as unknown as { window?: unknown }).window = undefined;
      const webRes = await resetMacOsCuaPermissions();
      expect(webRes.ok).toBe(false);
      expect(webRes.supported).toBe(false);

      // 2. Inside Tauri desktop, invokes `reset_macos_cua_permissions`
      const calls: string[] = [];
      (globalThis as unknown as { window?: unknown }).window = {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string) => {
            calls.push(cmd);
            return { ok: true, supported: true, message: "reset ok" };
          },
        },
      };
      const tauriRes = await resetMacOsCuaPermissions();
      expect(calls).toEqual(["reset_macos_cua_permissions"]);
      expect(tauriRes).toEqual({ ok: true, supported: true, message: "reset ok" });

      // 3. Rejection from invoke returns structured failure without throwing
      (globalThis as unknown as { window?: unknown }).window = {
        __TAURI_INTERNALS__: {
          invoke: async () => {
            throw new Error("tccutil failed");
          },
        },
      };
      const errRes = await resetMacOsCuaPermissions();
      expect(errRes.ok).toBe(false);
      expect(errRes.supported).toBe(true);
      expect(errRes.message).toContain("tccutil failed");
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
    }

    // 4. Static integration check on MacOsCuaPermissionPanel.tsx
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const panelSrc = readFileSync(join(srcRoot, "components", "MacOsCuaPermissionPanel.tsx"), "utf8");
    expect(panelSrc).toContain("resetMacOsCuaPermissions");
    expect(panelSrc).toContain("重置旧版授权缓存");
    expect(panelSrc).toContain(
      "升级版本后若系统设置开关已亮但仍显示未授权，可先点「重置旧版授权缓存」清除旧签名指纹后再重新勾选。",
    );
    expect(panelSrc).toContain("当前 Hub 暂无在线的 macOS 节点");
    // Recheck button must remain visible even when node is null
    expect(panelSrc).not.toMatch(/\{node\s*&&\s*\(\s*<button[^>]*onClick=\{[^}]*handleRecheckPermissions/);
  });

  it("v0.8.0 Wave 1: chat-stream builds TurnDecisionItem from decision_requested/answered/dismissed and settles pending decisions on cancel", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "e_u1",
        sessionId: "sess_dec",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Deploy release", permissionLevel: "L1" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "e_d1",
        sessionId: "sess_dec",
        turnIndex: 1,
        generation: 1,
        kind: "decision_requested",
        payload: {
          decisionId: "dec_001",
          title: "Rollout Strategy",
          contextMd: "Staging green",
          question: "Canary or full?",
          options: [
            { id: "canary", label: "Canary 10%", recommended: true },
            { id: "full", label: "Full 100%" },
          ],
          multiSelect: false,
          allowCustomText: true,
        },
        createdAt: 2000,
      },
      {
        seq: 3,
        eventId: "e_da1",
        sessionId: "sess_dec",
        turnIndex: 1,
        generation: 1,
        kind: "decision_answered",
        payload: {
          decisionId: "dec_001",
          status: "answered",
          selectedOptionIds: ["canary"],
          selectedLabels: ["Canary 10%"],
          customText: "Watch metrics",
          answeredBy: "owner",
          answeredAt: 4000,
        },
        createdAt: 4000,
      },
      {
        seq: 4,
        eventId: "e_u2",
        sessionId: "sess_dec",
        turnIndex: 2,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Next step", permissionLevel: "L1" },
        createdAt: 5000,
      },
      {
        seq: 5,
        eventId: "e_d2",
        sessionId: "sess_dec",
        turnIndex: 2,
        generation: 1,
        kind: "decision_requested",
        payload: {
          decisionId: "dec_002",
          title: "Cleanup",
          question: "Delete old branch?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
          multiSelect: false,
          allowCustomText: false,
        },
        createdAt: 6000,
      },
      {
        seq: 6,
        eventId: "e_cancel",
        sessionId: "sess_dec",
        turnIndex: 2,
        generation: 2,
        kind: "cancelled",
        payload: { reason: "user_cancelled" },
        createdAt: 7000,
      },
    ];

    const timeline = buildConversationTimeline(events, []);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]!.decisions).toHaveLength(1);
    expect(timeline[0]!.decisions[0]).toMatchObject({
      decisionId: "dec_001",
      title: "Rollout Strategy",
      status: "answered",
      selectedOptionIds: ["canary"],
      selectedLabels: ["Canary 10%"],
      customText: "Watch metrics",
      answeredBy: "owner",
      answeredAt: 4000,
    });
    expect(timeline[1]!.decisions).toHaveLength(1);
    expect(timeline[1]!.decisions[0]?.decisionId).toBe("dec_002");
    expect(timeline[1]!.decisions[0]?.status).toBe("superseded");

    // Verify classifyDurableWsEvent routes all decision events to inbox + sessions
    for (const kind of [
      "decision_requested",
      "decision_answered",
      "decision_dismissed",
      "decisions_updated",
    ]) {
      const cls = classifyDurableWsEvent({ kind, sessionId: "sess_dec" });
      expect(cls.scopes).toContain("inbox");
      expect(cls.scopes).toContain("sessions");
      expect(cls.incrementEventTick).toBe(true);
    }

    // Verify DecisionCard, NeedsYouView, ConversationStage, and BotHubView wire Wave 1 features cleanly
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const decisionCardSrc = readFileSync(join(srcRoot, "components", "DecisionCard.tsx"), "utf8");
    expect(decisionCardSrc).toContain("data-testid=\"decision-card\"");
    expect(decisionCardSrc).toContain("decision-option-btn");
    expect(decisionCardSrc).toContain("decision-custom-input");

    const needsYouSrc = readFileSync(join(srcRoot, "views", "NeedsYouView.tsx"), "utf8");
    expect(needsYouSrc).toContain("needs-you-decisions-section");
    expect(needsYouSrc).toContain("pendingDecisions");

    const botHubSrc = readFileSync(join(srcRoot, "views", "BotHubView.tsx"), "utf8");
    expect(botHubSrc).toContain("bot-tool-groups-section");
    expect(botHubSrc).toContain("MCP_TOOL_GROUP_PRESETS");
  });

  it("SessionPlanBar distinguishes running vs idle/stopped incomplete plans without misleading active labels", () => {
    const partialWithInProgress = {
      entries: [
        { content: "排查 Windows 测试偶现失败", status: "completed" as const, priority: "medium" as const },
        {
          content: "运行三端回归测试",
          activeForm: "正在运行三端回归测试",
          status: "in_progress" as const,
          priority: "high" as const,
        },
        { content: "提交 PR", status: "pending" as const, priority: "medium" as const },
      ],
      turnIndex: 2,
      updatedAt: 1000,
    };

    const partialPendingOnly = {
      entries: [
        { content: "排查 Windows 测试偶现失败", status: "completed" as const, priority: "medium" as const },
        { content: "运行三端回归测试", status: "completed" as const, priority: "high" as const },
        { content: "提交 PR", status: "pending" as const, priority: "medium" as const },
      ],
      turnIndex: 3,
      updatedAt: 2000,
    };

    // 1. Running session with partial completion keeps active label + spinner
    const runningSummary = summarizeSessionPlan(partialWithInProgress, "running")!;
    expect(resolveSessionPlanHeaderState(runningSummary, "running")).toEqual({
      mode: "running",
      isRunning: true,
      label: "进行中 1/3",
      stepPrefix: "· 当前：",
      stepText: "正在运行三端回归测试",
    });
    const runningHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: partialWithInProgress,
        sessionStatus: "running",
        defaultExpanded: true,
      }),
    );
    expect(runningHtml).toContain('data-state="running"');
    expect(runningHtml).toContain("进行中 1/3");
    expect(runningHtml).toContain("· 当前：正在运行三端回归测试");
    expect(runningHtml).toContain("animate-spin");

    // 2. Idle session with pending remaining step renders calm paused label (never alarming orange "未完成" or "进行中")
    const idlePendingSummary = summarizeSessionPlan(partialPendingOnly, "idle")!;
    expect(resolveSessionPlanHeaderState(idlePendingSummary, "idle")).toEqual({
      mode: "paused",
      isRunning: false,
      label: "待继续 · 2/3",
      stepPrefix: "· 下一步：",
      stepText: "提交 PR",
    });
    const idlePendingHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: partialPendingOnly,
        sessionStatus: "idle",
        defaultExpanded: true,
      }),
    );
    expect(idlePendingHtml).toContain('data-state="paused"');
    expect(idlePendingHtml).toContain("待继续 · 2/3");
    expect(idlePendingHtml).toContain("· 下一步：提交 PR");
    expect(idlePendingHtml).not.toContain("未完成");
    expect(idlePendingHtml).not.toContain("进行中");
    expect(idlePendingHtml).not.toContain("· 当前：");
    expect(idlePendingHtml).not.toContain("animate-spin");

    // 3. Idle/closed session with a stale `in_progress` plan entry (non-error pause vs true error)
    const idleStaleSummary = summarizeSessionPlan(partialWithInProgress, "idle")!;
    expect(resolveSessionPlanHeaderState(idleStaleSummary, "idle")).toEqual({
      mode: "paused",
      isRunning: false,
      label: "待继续 · 1/3",
      stepPrefix: "· 下一步：",
      stepText: "运行三端回归测试",
    });
    const idleStaleHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: partialWithInProgress,
        sessionStatus: "idle",
        defaultExpanded: true,
      }),
    );
    expect(idleStaleHtml).toContain('data-state="paused"');
    expect(idleStaleHtml).toContain("待继续 · 1/3");
    expect(idleStaleHtml).toContain("· 下一步：运行三端回归测试");
    expect(idleStaleHtml).not.toContain("进行中");
    expect(idleStaleHtml).not.toContain("· 当前：");
    expect(idleStaleHtml).not.toContain("animate-spin");

    // 4. Omitted sessionStatus falls back to plan entry inProgress state
    expect(resolveSessionPlanHeaderState(runningSummary).mode).toBe("running");
    expect(resolveSessionPlanHeaderState(idlePendingSummary).mode).toBe("paused");

    // 5. Completed plans keep completed labels cleanly
    const completedPlan = {
      entries: partialPendingOnly.entries.map((e) => ({ ...e, status: "completed" as const })),
      turnIndex: 4,
      updatedAt: 3000,
    };
    const doneIdleHtml = renderToStaticMarkup(
      createElement(SessionPlanBar, {
        plan: completedPlan,
        sessionStatus: "idle",
      }),
    );
    expect(doneIdleHtml).toContain('data-state="idle_complete"');
    expect(doneIdleHtml).toContain('data-complete="true"');
    expect(doneIdleHtml).toContain("已完成 3/3");
  });

  it("Wave 1C: enforces slim shell bounds on App / ConversationStage / RightInspector and wires P0-2 Diff inline review comments", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));

    // 1. Slim shell line-count bounds prevent god-file regressions
    const appShellLines = readFileSync(join(srcRoot, "App.tsx"), "utf8").split("\n").length;
    const stageShellLines = readFileSync(join(srcRoot, "components", "ConversationStage.tsx"), "utf8").split("\n").length;
    const inspectorShellLines = readFileSync(join(srcRoot, "components", "RightInspector.tsx"), "utf8").split("\n").length;
    expect(appShellLines).toBeLessThan(700);
    expect(stageShellLines).toBeLessThan(500);
    expect(inspectorShellLines).toBeLessThan(500);

    // 2. P0-2 DiffViewerPanel integrates DiffViewWithMultiSelect, buildExtendDataForFile, and safe confirm dialog
    const diffPanelSrc = readFileSync(join(srcRoot, "components", "DiffViewerPanel.tsx"), "utf8");
    expect(diffPanelSrc).toContain("DiffViewWithMultiSelect");
    expect(diffPanelSrc).toContain("diffViewAddWidget={true}");
    expect(diffPanelSrc).toContain("enableMultiSelect={true}");
    expect(diffPanelSrc).toContain("buildExtendDataForFile(");
    expect(diffPanelSrc).toContain("formatDiffReviewPrompt(");
    expect(diffPanelSrc).toContain("clearDiffReviewComments(");
    expect(diffPanelSrc).toContain("queueMicrotask(");
    expect(diffPanelSrc).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\b/);

    // 3. End-to-end dispatch wiring with 409 steer -> turns fallback & seamless rollover handling
    const inspectorBundle = readRightInspectorBundle(srcRoot);
    const appBundle = readAppBundle(srcRoot);
    expect(inspectorBundle).toContain("onSendReviewComments");
    expect(inspectorBundle).toContain("reviewSessionId={reviewSessionId}");
    expect(appBundle).toContain("handleSendDiffReviewComments");
    expect(appBundle).toContain("err instanceof HubApiError && err.status === 409");
    expect(appBundle).toContain("handleSeamlessSessionRollover(");
  });

  it("ConversationHeader prevents title squeeze and refresh-title label wrapping overlap in narrow 2-pane and 3-pane layouts", () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const headerSrc = readFileSync(
      join(srcRoot, "components", "conversation", "ConversationHeader.tsx"),
      "utf8",
    );
    const cssSrc = readFileSync(join(srcRoot, "styles", "index.css"), "utf8");

    // 1. Refresh title button is always compact icon-only with Sparkles + full tooltip (no wide inline text)
    const refreshBtnIdx = headerSrc.indexOf('data-testid="refresh-title-from-goal-btn"');
    expect(refreshBtnIdx).toBeGreaterThan(-1);
    const refreshBtnEnd = headerSrc.indexOf("</button>", refreshBtnIdx);
    expect(refreshBtnEnd).toBeGreaterThan(refreshBtnIdx);
    const refreshBtnSlice = headerSrc.slice(refreshBtnIdx, refreshBtnEnd);
    expect(refreshBtnSlice).toContain('whiteSpace: "nowrap"');
    expect(refreshBtnSlice).toContain("<Sparkles");
    expect(refreshBtnSlice).toContain("aria-label=");
    expect(refreshBtnSlice).toContain("title=");
    expect(refreshBtnSlice).not.toContain("hidden lg:inline");
    expect(refreshBtnSlice).not.toContain("<span");

    // 2. Verbose topbar button labels use container-query `.nous-chat-topbar-btn-label` (not viewport `hidden sm:inline`)
    expect(headerSrc).toContain('className="nous-chat-topbar-btn-label"');
    expect(headerSrc).not.toContain("hidden sm:inline");

    // 3. Container queries collapse button labels <=1020px (2-pane) and secondary actions <=820px (3-pane)
    expect(cssSrc).toMatch(
      /@container\s+chat-topbar\s*\(max-width:\s*1020px\)\s*\{[\s\S]*?\.nous-chat-topbar-btn-label\s*\{[\s\S]*?display:\s*none/,
    );
    expect(cssSrc).toMatch(
      /@container\s+chat-topbar\s*\(max-width:\s*820px\)\s*\{[\s\S]*?\.nous-chat-topbar-secondary\s*\{[\s\S]*?display:\s*none/,
    );

    // 4. Title column & button enforce readable minimum widths and bounded single-line geometry
    expect(headerSrc).toContain("minWidth: 140");
    expect(headerSrc).toContain("minWidth: 72");
    expect(headerSrc).toContain('flexDirection: "column"');
    expect(headerSrc).toContain("height: 22");
    expect(headerSrc).toContain('overflow: "hidden"');
    expect(headerSrc).toContain("minWidth: 0");
  });
});





