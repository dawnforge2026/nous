import { DiffFile } from "@git-diff-view/react";
import { describe, expect, it } from "vitest";
import {
  createDebouncedScheduler,
  isInsecureRemoteHttp,
  parseUnifiedDiff,
  scaleCanvasPoint,
  toWsUrl,
} from "./lib/api.js";
import {
  buildConversationTimeline,
  createRafDeltaBatcher,
  splitUnifiedDiffByFile,
  stabilizeStreamingMarkdown,
} from "./lib/chat-stream.js";
import {
  buildSandboxedVisualSrcDoc,
  extractMessageSegments,
  INLINE_VISUAL_CSP,
  INLINE_VISUAL_SANDBOX,
} from "./lib/inline-visuals.js";
import { isNewerSemver, WEB_APP_VERSION } from "./components/UpdateBanner.js";

describe("@nous/web cockpit utilities", () => {
  it("compares SemVer release tags accurately for updater notifications", () => {
    expect(WEB_APP_VERSION).toBe("0.6.0");
    expect(isNewerSemver("v0.6.1", "0.6.0")).toBe(true);
    expect(isNewerSemver("0.7.0", "0.6.0")).toBe(true);
    expect(isNewerSemver("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerSemver("v0.6.0", "0.6.0")).toBe(false);
    expect(isNewerSemver("0.5.4", "0.6.0")).toBe(false);
    expect(isNewerSemver("0.6.0", "0.6.0-rc.1")).toBe(true);
    expect(isNewerSemver("0.6.0-rc.1", "0.6.0")).toBe(false);
    expect(isNewerSemver("not-a-version", "0.6.0")).toBe(false);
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
      const doc = buildSandboxedVisualSrcDoc(segs[1].html, segs[1].id);
      expect(doc).toContain(`content="${INLINE_VISUAL_CSP}"`);
      expect(doc).not.toContain("default-src *");
      expect(doc).not.toContain("evil.example.com");
      expect(doc).toContain("nous-visual-resize");
    }
    expect(segs[2]).toEqual({ kind: "text", content: "Conclusion after chart." });
  });
});
