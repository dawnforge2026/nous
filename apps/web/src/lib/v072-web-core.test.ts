import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  bindSessionToWorkstream,
  deleteNode,
  dismissFailedJob,
  dismissFailedJobs,
  dismissOfflineNode,
  fetchLatestUpdate,
  fetchObservatory,
  fetchRepoFile,
  fetchRepoTree,
  fetchSessionEvents,
  formatRelativeTime as formatRelativeTimeFromApi,
  generateWorkstreamClosureSummary,
  getSessionDisplayTitle,
  type SessionPlanSnapshot,
} from "./api.js";
import { buildConversationTimeline, type UnifiedDiffFile } from "./chat-stream.js";
import {
  buildSandboxedVisualSrcDoc,
  INLINE_VISUAL_CSP,
  INLINE_VISUAL_SANDBOX,
} from "./inline-visuals.js";
import { credentialStoreName, macDragRegionProps } from "./platform.js";
import {
  extractQuickReplyOptions,
  filterActiveFoldedChains,
  foldRolloverChains,
  formatDurationHuman,
  formatRelativeTime,
  getSessionStatusMeta,
  sanitizeSessionTitle,
  SESSION_STATUS_META,
  stripMarkdownSummary,
} from "./rollover-chains.js";
import {
  checkDesktopUpdate,
  confirmAppQuit,
  confirmQuitAck,
  installDesktopUpdate,
  registerInlineVisual,
  setWindowThemeChrome,
  unregisterInlineVisual,
  UPDATER_ENDPOINT_STORAGE_KEY,
} from "./tauri-bridge.js";
import {
  cleanSnippetMarkdownPreservingMarks,
  formatWorkstreamMatchSource,
  parseHighlightedSnippetSegments,
} from "../components/CommandPalette.js";
import { localizeConnectError } from "../components/ConnectHubScreen.js";
import {
  computeDefaultExpandedFileKeys,
  formatLargeDiffBannerText,
  isLargeDiff,
  shouldDisableSyntaxHighlightByDefault,
} from "../components/DiffViewerPanel.js";
import {
  extractClickableFilePath,
  stripLeadingCodeBlankLines,
} from "../components/MarkdownRenderer.js";
import { summarizeSessionPlan } from "../components/SessionPlanBar.js";

describe("Nous v0.7.2 Wave 2 Web Core Utilities & Shared Components", () => {
  it("[PR-A-P0-3] foldRolloverChains collapses multi-segment chains cleanly and is strictly cycle-safe", () => {
    const linear = [
      { id: "s3", rolledOverTo: null, createdAt: 300, updatedAt: 350 },
      { id: "standalone", rolledOverTo: null, createdAt: 250, updatedAt: 280 },
      { id: "s2", rolledOverTo: "s3", createdAt: 200, updatedAt: 240 },
      { id: "s1", rolledOverTo: "s2", createdAt: 100, updatedAt: 150 },
    ];
    const folded = foldRolloverChains(linear);
    expect(folded).toHaveLength(2);
    expect(folded[0]).toEqual({
      logicalLaneId: "s1",
      rolloverCount: 2,
      generationIndex: 3,
      latest: linear[0],
      segments: [linear[3], linear[2], linear[0]],
      segmentCount: 3,
      allIds: ["s1", "s2", "s3"],
      rootId: "s1",
    });
    expect(folded[1]).toEqual({
      logicalLaneId: "standalone",
      rolloverCount: 0,
      generationIndex: 1,
      latest: linear[1],
      segments: [linear[1]],
      segmentCount: 1,
      allIds: ["standalone"],
      rootId: "standalone",
    });

    // Cycle safety: self-loop + 2-node cycle + dangling successor
    const cyclic = [
      { id: "c1", rolledOverTo: "c2", createdAt: 10 },
      { id: "c2", rolledOverTo: "c1", createdAt: 20 },
      { id: "self", rolledOverTo: "self", createdAt: 30 },
      { id: "dangling", rolledOverTo: "s_missing", createdAt: 40 },
    ];
    const cyclicFolded = foldRolloverChains(cyclic);
    const allSeenIds = cyclicFolded.flatMap((c) => c.allIds).sort();
    expect(allSeenIds).toEqual(["c1", "c2", "dangling", "self"]);
    expect(cyclicFolded.find((c) => c.rootId === "c1")?.segmentCount).toBe(2);
    expect(cyclicFolded.find((c) => c.rootId === "self")?.segmentCount).toBe(1);
    expect(cyclicFolded.find((c) => c.rootId === "dangling")?.segmentCount).toBe(1);
  });

  it("[PR-A-P0-3] SESSION_STATUS_META aligns strictly with SessionStatusSchema (closed is muted gray, never green)", () => {
    expect(Object.keys(SESSION_STATUS_META).sort()).toEqual([
      "awaiting_approval",
      "checkpointing",
      "closed",
      "idle",
      "interrupted_unknown",
      "paused",
      "running",
    ]);
    expect(SESSION_STATUS_META.closed.dotClass).toBe("offline");
    expect(SESSION_STATUS_META.closed.badgeClass).toBe("");
    expect(SESSION_STATUS_META.closed.isTerminal).toBe(true);
    expect(SESSION_STATUS_META.interrupted_unknown.dotClass).toBe("danger");
    expect(SESSION_STATUS_META.interrupted_unknown.isAttention).toBe(true);
    expect(SESSION_STATUS_META.checkpointing.dotClass).toBe("running");
    expect(getSessionStatusMeta("unknown_future_state").dotClass).toBe("offline");
  });

  it("[PR-B-3 / PR-C-3] formats durations & relative times cleanly (never '0 分钟前')", () => {
    expect(formatDurationHuman(0)).toBe("0ms");
    expect(formatDurationHuman(-50)).toBe("0ms");
    expect(formatDurationHuman(420)).toBe("420ms");
    expect(formatDurationHuman(1500)).toBe("1.5s");
    expect(formatDurationHuman(5000)).toBe("5s");
    expect(formatDurationHuman(858_100)).toBe("14m 18s");
    expect(formatDurationHuman(4_320_000)).toBe("1h 12m");

    const now = 1_750_000_000_000;
    expect(formatRelativeTime(now, now)).toBe("刚刚");
    expect(formatRelativeTime(now - 45_000, now)).toBe("刚刚");
    expect(formatRelativeTime(now - 59_000, now)).toBe("刚刚");
    expect(formatRelativeTimeFromApi(now - 55_000, now)).toBe("刚刚");
    expect(formatRelativeTime(now - 60_000, now)).toBe("1 分钟前");
    expect(formatRelativeTime(now - 7_200_000, now)).toBe("2 小时前");
    expect(formatRelativeTime(now - 172_800_000, now)).toBe("2 天前");
  });

  it("[PR-C-3 / PR-C-5] sanitizes session titles and strips Markdown without eating snake_case_id underscores", () => {
    expect(
      sanitizeSessionTitle(
        '[TIER:L1] [turn:4] 【来自主人飞书私聊】\n## 排查 `nous_bot_delegate` 异常（执行说明：仅返回摘要）',
      ),
    ).toBe("排查 nous_bot_delegate 异常");

    expect(
      sanitizeSessionTitle('<card title="发布前回归检查"></card>'),
    ).toBe("发布前回归检查");

    expect(
      stripMarkdownSummary(
        "### 总结\n- 修复 **foo_bar_baz** 与 _斜体强调_，保留 `my_service_v2` 和 [详情](https://example.test)",
      ),
    ).toBe("总结 修复 foo_bar_baz 与 斜体强调，保留 my_service_v2 和 详情");

    expect(
      getSessionDisplayTitle({
        id: "sess_12345678",
        title: "[TIER:L1] 【来自主人飞书私聊】 修复 diff_viewer_panel 内存泄漏",
        firstUserPreview: null,
        branchName: null,
        turnCount: 2,
      }),
    ).toBe("修复 diff_viewer_panel 内存泄漏");
  });

  it("[PR-B-3 #4] extractQuickReplyOptions parses [OPTIONS: A | B | C] while ignoring fenced code blocks", () => {
    const md = [
      "请选择下一步方案：",
      "```md",
      "[OPTIONS: 示例代码中的选项 | 不应被提取]",
      "```",
      "",
      "[OPTIONS: 立即执行重构 | 先看 Diff 方案 | 暂缓]",
    ].join("\n");

    const parsed = extractQuickReplyOptions(md);
    expect(parsed.options).toEqual(["立即执行重构", "先看 Diff 方案", "暂缓"]);
    expect(parsed.cleanedMarkdown).toContain("[OPTIONS: 示例代码中的选项 | 不应被提取]");
    expect(parsed.cleanedMarkdown).not.toContain("立即执行重构");
  });

  it("[PR-A-P0-6 / PR-C-7] platform helpers return OS-accurate credentialStoreName and mac-only drag props", () => {
    expect(credentialStoreName("Win32")).toBe("Windows 凭据管理器");
    expect(credentialStoreName("MacIntel")).toBe("macOS 钥匙串");
    expect(credentialStoreName("Linux x86_64")).toBe("系统密钥环");

    expect(macDragRegionProps(true)).toEqual({ "data-tauri-drag-region": "" });
    expect(macDragRegionProps(false)).toEqual({});
  });

  it("[PR-A-P0-7 / PR-C-7] tauri-bridge wraps Wave 1 commands and honors localStorage updaterEndpoint", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const storage = new Map<string, string>();
    const g = globalThis as unknown as {
      window?: {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
        localStorage?: {
          getItem: (k: string) => string | null;
          setItem: (k: string, v: string) => void;
          removeItem: (k: string) => void;
        };
      };
    };
    const prevWindow = g.window;

    g.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd === "register_inline_visual") return "http://nous-visual.localhost/tok-123";
          if (cmd === "check_for_update") {
            return { version: "0.7.2", currentVersion: "0.7.1", notes: "ok" };
          }
          if (cmd === "install_update") return true;
          return undefined;
        },
      },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => {
          storage.set(k, v);
        },
        removeItem: (k) => {
          storage.delete(k);
        },
      },
    };

    try {
      storage.set(UPDATER_ENDPOINT_STORAGE_KEY, "http://intranet.local/nous/latest.json");

      const visualUrl = await registerInlineVisual("<div>hi</div>");
      expect(visualUrl).toBe("http://nous-visual.localhost/tok-123");
      await unregisterInlineVisual(visualUrl!);
      await setWindowThemeChrome(true);
      await confirmAppQuit();

      const updateInfo = await checkDesktopUpdate(null, 8000);
      expect(updateInfo?.version).toBe("0.7.2");
      expect(await installDesktopUpdate()).toBe(true);

      expect(calls).toEqual([
        { cmd: "register_inline_visual", args: { html: "<div>hi</div>" } },
        { cmd: "unregister_inline_visual", args: { tokenOrUrl: "http://nous-visual.localhost/tok-123" } },
        { cmd: "set_window_theme_chrome", args: { dark: true } },
        { cmd: "confirm_app_quit", args: undefined },
        {
          cmd: "check_for_update",
          args: { endpoint: "http://intranet.local/nous/latest.json", timeoutMs: 8000 },
        },
        {
          cmd: "install_update",
          args: { endpoint: "http://intranet.local/nous/latest.json" },
        },
      ]);
    } finally {
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }
  });

  it("api.ts new REST helpers build exact v0.7.2 Hub URLs and payloads", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const g = globalThis as unknown as { fetch?: typeof fetch };
    const prevFetch = g.fetch;
    g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true, events: [], entries: [], updatedSessionIds: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const hub = "http://127.0.0.1:8787";
      await fetchSessionEvents(hub, "sess_1", { tail: 100, beforeSeq: 42 });
      await fetchRepoTree(hub, "node_1", "/repo", "apps/web");
      await fetchRepoFile(hub, "node_1", "/repo", "apps/web/src/App.tsx");
      await deleteNode(hub, "node_old", true);
      await dismissFailedJob(hub, "job_1");
      await dismissFailedJobs(hub, ["job_1", "job_2"]);
      await generateWorkstreamClosureSummary(hub, "ws_1");
      await bindSessionToWorkstream(hub, "ws_1", "sess_1", true);
      await fetchObservatory(hub, { range: "7d", botId: "bot_1" });
      await fetchLatestUpdate(hub, "http://mirror.local/latest.json", { force: true });

      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET http://127.0.0.1:8787/api/v1/sessions/sess_1/events?tail=100&beforeSeq=42",
        "GET http://127.0.0.1:8787/api/v1/nodes/node_1/files/tree?cwd=%2Frepo&path=apps%2Fweb",
        "GET http://127.0.0.1:8787/api/v1/nodes/node_1/files/content?cwd=%2Frepo&path=apps%2Fweb%2Fsrc%2FApp.tsx",
        "DELETE http://127.0.0.1:8787/api/v1/nodes/node_old?force=true",
        "POST http://127.0.0.1:8787/api/v1/jobs/job_1/dismiss",
        "POST http://127.0.0.1:8787/api/v1/jobs/dismiss-failed",
        "POST http://127.0.0.1:8787/api/v1/workstreams/ws_1/generate-closure-summary",
        "POST http://127.0.0.1:8787/api/v1/workstreams/ws_1/sessions/bind",
        "GET http://127.0.0.1:8787/api/v1/observatory?range=7d&botId=bot_1",
        "GET http://127.0.0.1:8787/api/v1/updates/latest?force=1&endpoint=http%3A%2F%2Fmirror.local%2Flatest.json",
      ]);
      expect(JSON.parse(requests[5]!.body!)).toEqual({ jobIds: ["job_1", "job_2"] });
      expect(JSON.parse(requests[7]!.body!)).toEqual({ sessionId: "sess_1", includeSubtree: true });
    } finally {
      g.fetch = prevFetch;
    }
  });

  it("[PR-A-P0-1] DiffViewerPanel large-diff OOM guardrails collapse >20 files or >1500 lines and disable highlight >1000 lines", () => {
    const makeFile = (name: string, additions: number, deletions = 0): UnifiedDiffFile => ({
      fileName: name,
      fileLang: "typescript",
      additions,
      deletions,
      lineCount: additions + deletions,
      hunks: ["@@ -1 +1 @@"],
    });

    // 25 small files -> large diff: ONLY index 0 (<500 lines) expanded (stable file key)
    const manyFiles = Array.from({ length: 25 }, (_, i) => makeFile(`src/f${i}.ts`, 10, 5));
    expect(isLargeDiff(manyFiles)).toBe(true);
    const expandedMany = computeDefaultExpandedFileKeys(manyFiles);
    expect([...expandedMany]).toEqual(["src/f0.ts"]);

    // 2 huge files (>1500 lines total, first file >= 500 lines) -> ALL collapsed
    const hugeFiles = [makeFile("src/big1.ts", 900, 200), makeFile("src/big2.ts", 600, 100)];
    expect(isLargeDiff(hugeFiles)).toBe(true);
    expect([...computeDefaultExpandedFileKeys(hugeFiles)]).toEqual([]);
    expect(shouldDisableSyntaxHighlightByDefault(hugeFiles[0]!)).toBe(true);
    expect(shouldDisableSyntaxHighlightByDefault(hugeFiles[1]!)).toBe(false);
  });

  it("[PR-B-1] summarizeSessionPlan computes progress counts, current active step, and idle completion", () => {
    const plan: SessionPlanSnapshot = {
      entries: [
        { content: "阅读协议变更", status: "completed", priority: "medium" },
        { content: "重构 DiffViewerPanel", activeForm: "正在重构 DiffViewerPanel", status: "in_progress", priority: "high" },
        { content: "运行单测验证", status: "pending", priority: "medium" },
      ],
      turnIndex: 2,
      updatedAt: Date.now(),
    };
    const running = summarizeSessionPlan(plan, "running");
    expect(running).toMatchObject({
      total: 3,
      completed: 1,
      inProgress: 1,
      pending: 1,
      pct: 33,
      allCompleted: false,
      isIdleComplete: false,
      badgeText: "1/3",
    });
    expect(running?.currentEntry?.activeForm).toBe("正在重构 DiffViewerPanel");

    const donePlan: SessionPlanSnapshot = {
      entries: plan.entries.map((e) => ({ ...e, status: "completed" })),
      turnIndex: 3,
      updatedAt: Date.now(),
    };
    expect(summarizeSessionPlan(donePlan, "idle")).toMatchObject({
      allCompleted: true,
      isIdleComplete: true,
      pct: 100,
      badgeText: "3/3",
    });
  });

  it("[PR-B-3 #6 / PR-C-4 / PR-C-6] MarkdownRenderer, CommandPalette, ConnectHubScreen & Timeline helpers behave accurately", () => {
    // Clickable repo paths
    expect(extractClickableFilePath("apps/web/src/App.tsx:142")).toBe("apps/web/src/App.tsx");
    expect(extractClickableFilePath("./packages/protocol/src/common.ts#L10-L25")).toBe(
      "packages/protocol/src/common.ts",
    );
    expect(extractClickableFilePath("Cargo.toml")).toBe("Cargo.toml");
    expect(extractClickableFilePath("https://example.com/a.ts")).toBeNull();
    expect(extractClickableFilePath("../etc/passwd")).toBeNull();
    expect(extractClickableFilePath("javascript:alert(1)")).toBeNull();

    // Leading blank line removal preserves first-line indentation
    expect(stripLeadingCodeBlankLines("\n\n  const x = 1;\n")).toBe("  const x = 1;\n");

    // Snippet Markdown stripping preserves <mark> and snake_case_id
    expect(
      cleanSnippetMarkdownPreservingMarks("## 修复 **<mark>workstream_docs_fts</mark>** 检索"),
    ).toBe("修复 <mark>workstream_docs_fts</mark> 检索");

    // Multi-term fallback highlighting
    expect(
      parseHighlightedSnippetSegments("修复 merge-base 大 Diff 保护", "merge-base Diff"),
    ).toEqual([
      { text: "修复 ", marked: false },
      { text: "merge-base", marked: true },
      { text: " 大 ", marked: false },
      { text: "Diff", marked: true },
      { text: " 保护", marked: false },
    ]);

    expect(formatWorkstreamMatchSource("doc", "接口契约", "api-spec")).toBe("文档 · 接口契约");
    expect(formatWorkstreamMatchSource("closure")).toBe("结项总结");

    // 401 auth error localization
    expect(localizeConnectError("HTTP 401 Unauthorized", "auth_required")).toContain("API Token 无效");

    // Timeline preserves matchedRule & matchedSnippet on approval_req
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "e1",
        sessionId: "s1",
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "ap_1",
          toolName: "Bash",
          summary: "删除目录",
          commandPreview: "rm -rf /var/tmp/x",
          matchedRule: "rm -rf",
          matchedSnippet: "rm -rf /var/tmp/x",
          level: "L2",
        },
        createdAt: 1000,
      },
    ]);
    expect(turns[0]?.approvals[0]).toMatchObject({
      approvalId: "ap_1",
      matchedRule: "rm -rf",
      matchedSnippet: "rm -rf /var/tmp/x",
    });
  });

  it("[AGENTS.md security invariants] InlineVisualCard keeps strict sandbox + CSP and ConfirmDialog prevents danger autoFocus & focus-bounce", () => {
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_CSP).toContain("default-src 'none'");

    const libDir = dirname(fileURLToPath(import.meta.url));
    const visualSrc = readFileSync(join(libDir, "..", "components", "InlineVisualCard.tsx"), "utf8");
    expect(visualSrc).toContain("sandbox={INLINE_VISUAL_SANDBOX}");
    expect(visualSrc).toContain("registerInlineVisual");
    expect(visualSrc).toContain("unregisterInlineVisual");
    // Every <iframe ...> must strictly use sandbox={INLINE_VISUAL_SANDBOX} and NEVER allow-same-origin
    const iframeTags = visualSrc.match(/<iframe[\s\S]*?\/>/g) ?? [];
    expect(iframeTags.length).toBeGreaterThanOrEqual(2);
    for (const tag of iframeTags) {
      expect(tag).toContain("sandbox={INLINE_VISUAL_SANDBOX}");
      expect(tag).not.toContain("allow-same-origin");
    }

    const confirmSrc = readFileSync(join(libDir, "..", "components", "ConfirmDialog.tsx"), "utf8");
    expect(confirmSrc).toContain("onCloseAutoFocus");
    expect(confirmSrc).toContain("autoFocus={isDanger}");
    expect(confirmSrc).toContain("autoFocus={!isDanger}");
  });

  it("[FE-P1-5 #1] filterActiveFoldedChains drops orphaned closed rollover predecessors while keeping active and standalone closed sessions", () => {
    const activeList = [
      { id: "s1_orphan", status: "closed", rolledOverTo: "s2_archived", createdAt: 10, updatedAt: 20 },
      { id: "c1", status: "closed", rolledOverTo: "c2", createdAt: 30, updatedAt: 40 },
      { id: "c2", status: "idle", rolledOverTo: null, createdAt: 50, updatedAt: 60 },
      { id: "standalone_closed", status: "closed", rolledOverTo: null, createdAt: 70, updatedAt: 80 },
    ];
    const folded = foldRolloverChains(activeList);
    expect(folded.map((c) => c.latest.id)).toEqual(["s1_orphan", "c2", "standalone_closed"]);

    const filtered = filterActiveFoldedChains(folded);
    expect(filtered.map((c) => c.latest.id)).toEqual(["c2", "standalone_closed"]);
    expect(filtered[0]?.allIds).toEqual(["c1", "c2"]);
  });

  it("[FE-P1-6 #1] extractQuickReplyOptions strictly parses standalone last non-empty line, ignores fences/inline backticks, and rejects >80-char options", () => {
    // 1. Standalone last line with trailing blank lines & whitespace -> parsed cleanly
    const valid = extractQuickReplyOptions("请选择下一步：\n\n  [OPTIONS: 继续 | 取消]   \n\n");
    expect(valid.options).toEqual(["继续", "取消"]);
    expect(valid.cleanedMarkdown).toBe("请选择下一步：");

    // 2. [OPTIONS: ...] NOT on last non-empty line -> rejected
    const midMsg = "[OPTIONS: A | B]\n\n补充说明：上面只是示例。";
    expect(extractQuickReplyOptions(midMsg)).toEqual({ cleanedMarkdown: midMsg, options: [] });

    // 3. Mixed prose + [OPTIONS: ...] on last line -> rejected
    const mixed = "请回复 [OPTIONS: A | B]";
    expect(extractQuickReplyOptions(mixed)).toEqual({ cleanedMarkdown: mixed, options: [] });

    // 4. Wrapped in inline backticks -> rejected
    const inlineCode = "`[OPTIONS: A | B]`";
    expect(extractQuickReplyOptions(inlineCode)).toEqual({ cleanedMarkdown: inlineCode, options: [] });

    // 5. Inside unclosed backtick fence -> rejected
    const unclosedBacktick = "示例：\n```md\n[OPTIONS: A | B]";
    expect(extractQuickReplyOptions(unclosedBacktick)).toEqual({
      cleanedMarkdown: unclosedBacktick,
      options: [],
    });

    // 6. Inside closed & unclosed tilde (~~~) fences -> rejected
    const closedTilde = "~~~md\n[OPTIONS: A | B]\n~~~";
    expect(extractQuickReplyOptions(closedTilde)).toEqual({
      cleanedMarkdown: closedTilde,
      options: [],
    });
    const unclosedTilde = "~~~md\n[OPTIONS: A | B]";
    expect(extractQuickReplyOptions(unclosedTilde)).toEqual({
      cleanedMarkdown: unclosedTilde,
      options: [],
    });

    // 7. Reject if ANY individual option exceeds 80 chars; accept exact 80-char option
    const tooLong = `请选择：\n[OPTIONS: 正常选项 | ${"x".repeat(81)}]`;
    expect(extractQuickReplyOptions(tooLong)).toEqual({ cleanedMarkdown: tooLong, options: [] });

    const exact80 = `请选择：\n[OPTIONS: ${"a".repeat(80)} | B]`;
    expect(extractQuickReplyOptions(exact80).options).toEqual(["a".repeat(80), "B"]);
  });

  it("[FE-P1-6 #3 & DESKTOP-P1-1] dismissOfflineNode REST helper and confirmQuitAck Tauri command invoke exact endpoints", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const g = globalThis as unknown as {
      fetch?: typeof fetch;
      window?: { __TAURI_INTERNALS__?: { invoke?: (cmd: string) => Promise<unknown> } };
    };
    const prevFetch = g.fetch;
    const prevWindow = g.window;
    const invokedCmds: string[] = [];

    g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method ?? "GET" });
      return new Response(JSON.stringify({ ok: true, nodeId: "node_standby", dismissedAt: 1234 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    g.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string) => {
          invokedCmds.push(cmd);
          return undefined;
        },
      },
    };

    try {
      const res = await dismissOfflineNode("http://127.0.0.1:8787", "node_standby");
      expect(res.ok).toBe(true);
      expect(requests).toEqual([
        { url: "http://127.0.0.1:8787/api/v1/nodes/node_standby/dismiss-offline", method: "POST" },
      ]);

      await confirmQuitAck();
      expect(invokedCmds).toEqual(["confirm_quit_ack"]);
    } finally {
      g.fetch = prevFetch;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it("[P2 real-device polish] InlineVisualCard tight height, ConnectHubScreen initial auth hint, and DiffViewerPanel banner text", () => {
    // 1. InlineVisualCard srcDoc measures body.getBoundingClientRect().height without scrollHeight feedback loop
    const srcDoc = buildSandboxedVisualSrcDoc("<div>hello</div>", "card_1", "light");
    expect(srcDoc).toContain("height: auto;");
    expect(srcDoc).toContain("min-height: 0;");
    expect(srcDoc).toContain("getBoundingClientRect()");
    expect(srcDoc).not.toContain("documentElement.scrollHeight");
    expect(srcDoc).toContain(INLINE_VISUAL_CSP);

    const libDir = dirname(fileURLToPath(import.meta.url));
    const visualSrc = readFileSync(join(libDir, "..", "components", "InlineVisualCard.tsx"), "utf8");
    expect(visualSrc).toContain("const MIN_HEIGHT = 80;");
    expect(visualSrc).toContain("Math.ceil(data.height) + 2");
    expect(visualSrc).not.toContain("Math.ceil(data.height) + 12");

    // 2. ConnectHubScreen localizes initial unsubmitted Hub 401 guidance into Chinese
    const localized = localizeConnectError(
      "Valid Hub API Bearer token or session cookie required",
      "auth_required",
    );
    expect(localized).toContain("NOUS_API_TOKEN");
    expect(localized).not.toContain("Bearer token");

    // 3. DiffViewerPanel large-diff banner accurately reflects whether file #1 is expanded or all collapsed
    expect(formatLargeDiffBannerText(25, 1)).toContain(
      "默认仅展开首个文件，其余按需点击渲染（共 25 个文件）",
    );
    expect(formatLargeDiffBannerText(2, 0)).toContain(
      "默认全部折叠，点击文件名按需渲染（共 2 个文件）",
    );
  });
});
