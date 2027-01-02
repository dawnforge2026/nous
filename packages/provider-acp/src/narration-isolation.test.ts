import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter, resolveFinalTurnTextAndNarration } from "./acp-adapter.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Wave 0: Pre-tool intermediate narration isolation from done.finalText", () => {
  it("resolveFinalTurnTextAndNarration separates pre-tool narration and preserves safe fallbacks", () => {
    // 1. Single-segment turn without tools -> no narrationSegments
    expect(
      resolveFinalTurnTextAndNarration({
        preToolSegments: [],
        postToolTextChunks: ["Hello ", "world!"],
        fullTextChunks: ["Hello ", "world!"],
      }),
    ).toEqual({
      finalText: "Hello world!",
    });

    // 2. Pre-tool narration + post-tool final answer
    expect(
      resolveFinalTurnTextAndNarration({
        preToolSegments: ["I'm fetching metadata...\n", "Waiting for command to finish..."],
        postToolTextChunks: ["Here is the clean final answer."],
        fullTextChunks: [
          "I'm fetching metadata...\n",
          "Waiting for command to finish...",
          "Here is the clean final answer.",
        ],
      }),
    ).toEqual({
      finalText: "Here is the clean final answer.",
      narrationSegments: ["I'm fetching metadata...", "Waiting for command to finish..."],
    });

    // 3. Empty trailing text after trailing side-effect tool -> falls back to last pre-tool segment
    expect(
      resolveFinalTurnTextAndNarration({
        preToolSegments: ["Checking status...", "Final report: deployment succeeded."],
        postToolTextChunks: ["   \n"],
        fullTextChunks: ["Checking status...", "Final report: deployment succeeded.", "   \n"],
      }),
    ).toEqual({
      finalText: "Final report: deployment succeeded.",
      narrationSegments: ["Checking status..."],
    });

    // 4. Single pre-tool segment followed by trailing side-effect tool -> promotes segment with no narrationSegments
    expect(
      resolveFinalTurnTextAndNarration({
        preToolSegments: ["Saved your preference and scheduled a reminder."],
        postToolTextChunks: [],
        fullTextChunks: ["Saved your preference and scheduled a reminder."],
      }),
    ).toEqual({
      finalText: "Saved your preference and scheduled a reminder.",
    });

    // 5. Completely empty turn -> empty finalText
    expect(
      resolveFinalTurnTextAndNarration({
        preToolSegments: [],
        postToolTextChunks: [],
        fullTextChunks: [],
      }),
    ).toEqual({
      finalText: "",
    });
  });

  it("isolates pre-tool narration over a real ACP child process and handles trailing side-effect tools safely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-narration-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const req = createRequire(import.meta.url);
    const sdkEntryUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "mock-narration-agent.mjs");
    writeFileSync(
      agentScript,
      `import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkEntryUrl)};

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const emitText = (client, sid, text) =>
  client.notify(acp.methods.client.session.update, {
    sessionId: sid,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });
const emitTool = async (client, sid, id, name) => {
  await client.notify(acp.methods.client.session.update, {
    sessionId: sid,
    update: { sessionUpdate: "tool_call", toolCallId: id, name, title: name, rawInput: {} },
  });
  await client.notify(acp.methods.client.session.update, {
    sessionId: sid,
    update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: { ok: true } },
  });
};

let counter = 0;
await acp
  .agent({ name: "mock-narration-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
    agentInfo: { name: "mock-narration-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    counter += 1;
    return { sessionId: "narr_sess_" + counter };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\\n");

    if (text.includes("SCENARIO_PRE_TOOL_NARRATION")) {
      await emitText(ctx.client, sid, "I'm fetching metadata...");
      await emitTool(ctx.client, sid, "tc_1", "read_file");
      await emitText(ctx.client, sid, "Running verification command...");
      await emitTool(ctx.client, sid, "tc_2", "run_command");
      await emitText(ctx.client, sid, "Final answer: build is green.");
      return { stopReason: "end_turn" };
    }

    if (text.includes("SCENARIO_TRAILING_SIDE_EFFECT")) {
      await emitText(ctx.client, sid, "Investigating issue...");
      await emitTool(ctx.client, sid, "tc_10", "grep_search");
      await emitText(ctx.client, sid, "Root cause fixed in parser.ts.");
      await emitTool(ctx.client, sid, "tc_11", "nous_memory_upsert");
      return { stopReason: "end_turn" };
    }

    if (text.includes("SCENARIO_SINGLE_PRE_TOOL")) {
      await emitText(ctx.client, sid, "Scheduled wakeup for 10 minutes.");
      await emitTool(ctx.client, sid, "tc_20", "nous_schedule_wakeup");
      return { stopReason: "end_turn" };
    }

    await emitText(ctx.client, sid, "Plain reply without tools.");
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "mock-narration-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    // Case 1: Pre-tool narration stripped from done.finalText and attached to narrationSegments
    const events1: CanonicalTurnEvent[] = [];
    const res1 = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_PRE_TOOL_NARRATION",
      onEvent: (ev) => events1.push(ev),
    });
    expect(res1.finalText).toBe("Final answer: build is green.");
    expect(res1.narrationSegments).toEqual([
      "I'm fetching metadata...",
      "Running verification command...",
    ]);
    const done1 = events1.find((e) => e.type === "done");
    expect(done1).toMatchObject({
      type: "done",
      finalText: "Final answer: build is green.",
      narrationSegments: ["I'm fetching metadata...", "Running verification command..."],
    });

    // Case 2: Trailing side-effect tool with empty trailing text -> falls back to last pre-tool segment
    const events2: CanonicalTurnEvent[] = [];
    const res2 = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_TRAILING_SIDE_EFFECT",
      onEvent: (ev) => events2.push(ev),
    });
    expect(res2.finalText).toBe("Root cause fixed in parser.ts.");
    expect(res2.narrationSegments).toEqual(["Investigating issue..."]);
    const done2 = events2.find((e) => e.type === "done");
    expect(done2).toMatchObject({
      type: "done",
      finalText: "Root cause fixed in parser.ts.",
      narrationSegments: ["Investigating issue..."],
    });

    // Case 3: Single pre-tool segment + trailing side-effect tool -> promoted cleanly without narrationSegments
    const events3: CanonicalTurnEvent[] = [];
    const res3 = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_SINGLE_PRE_TOOL",
      onEvent: (ev) => events3.push(ev),
    });
    expect(res3.finalText).toBe("Scheduled wakeup for 10 minutes.");
    expect(res3.narrationSegments).toBeUndefined();
    const done3 = events3.find((e) => e.type === "done");
    expect(done3).toBeDefined();
    expect(done3 && done3.type === "done" ? done3.narrationSegments : "bad").toBeUndefined();

    // Case 4: Zero-tool turn -> backward-compatible exact finalText with no narrationSegments
    const res4 = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_PLAIN",
      onEvent: () => undefined,
    });
    expect(res4.finalText).toBe("Plain reply without tools.");
    expect(res4.narrationSegments).toBeUndefined();
  }, 20_000);
});
