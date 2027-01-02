import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import { AcpProviderAdapter } from "./acp-adapter.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function writeMockEmptyReplyAgent(dir: string): string {
  const req = createRequire(import.meta.url);
  const sdkEntryUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
  const agentScript = join(dir, "mock-empty-reply-agent.mjs");
  writeFileSync(
    agentScript,
    `import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkEntryUrl)};

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const emitThought = (client, sid, text) =>
  client.notify(acp.methods.client.session.update, {
    sessionId: sid,
    update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
  });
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
const sessionModes = new Map();
const promptCountBySession = new Map();

await acp
  .agent({ name: "mock-empty-reply-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
    agentInfo: { name: "mock-empty-reply-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    counter += 1;
    return { sessionId: "empty_sess_" + counter };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\\n");
    const count = (promptCountBySession.get(sid) ?? 0) + 1;
    promptCountBySession.set(sid, count);
    if (count === 1) {
      sessionModes.set(sid, text);
    }
    const mode = sessionModes.get(sid) ?? text;

    if (mode.includes("SCENARIO_THINKING_TOOL_WHITESPACE_RECOVER")) {
      if (count === 1) {
        await emitThought(ctx.client, sid, "Inspecting repository files...");
        await emitTool(ctx.client, sid, "tc_read_1", "read_file");
        await emitThought(ctx.client, sid, "Found root cause, ready to answer.");
        await emitText(ctx.client, sid, "\\n");
        return {
          stopReason: "end_turn",
          usage: {
            inputTokens: 1000,
            cachedReadTokens: 400,
            outputTokens: 250,
            peakContextTokens: 1200,
            costUsd: 0.01,
          },
        };
      }
      // Continuation retry must mention previous response finished without visible answer text
      const hasContinuationHint = /without any visible answer text/i.test(text);
      await emitText(
        ctx.client,
        sid,
        hasContinuationHint
          ? "Recovered visible reply (prompts=" + count + ")"
          : "UNEXPECTED_PROMPT",
      );
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1400,
          cachedReadTokens: 1000,
          outputTokens: 120,
          peakContextTokens: 1500,
          costUsd: 0.005,
        },
      };
    }

    if (mode.includes("SCENARIO_STILL_EMPTY_CAP")) {
      await emitThought(ctx.client, sid, "Thinking round " + count);
      await emitText(ctx.client, sid, count === 1 ? "\\n  " : "  \\t\\n");
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 100, cachedReadTokens: 20, outputTokens: 10 },
      };
    }

    if (mode.includes("SCENARIO_CANCELLED")) {
      await emitThought(ctx.client, sid, "Interrupted thinking...");
      await emitText(ctx.client, sid, "\\n");
      return { stopReason: "cancelled" };
    }

    if (mode.includes("SCENARIO_REFUSAL")) {
      await emitThought(ctx.client, sid, "Refusing request...");
      await emitText(ctx.client, sid, "   ");
      return { stopReason: "refusal" };
    }

    if (mode.includes("SCENARIO_PERMISSION_REJECTED")) {
      await emitThought(ctx.client, sid, "Attempting write...");
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc_perm_1",
          title: "Write protected file",
          kind: "edit",
          rawInput: { path: "/protected.txt" },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      await emitText(ctx.client, sid, "\\n");
      return { stopReason: "end_turn" };
    }

    if (mode.includes("SCENARIO_USER_DECISION_TOOL")) {
      await emitThought(ctx.client, sid, "Need owner choice via decision card.");
      await emitTool(ctx.client, sid, "tc_dec_1", "nous_ask_decision");
      return { stopReason: "end_turn" };
    }

    if (mode.includes("SCENARIO_PRE_TOOL_NARRATION_ONLY")) {
      await emitText(ctx.client, sid, "Saved your preference.");
      await emitTool(ctx.client, sid, "tc_mem_1", "nous_memory_upsert");
      return { stopReason: "end_turn" };
    }

    if (mode.includes("SCENARIO_EXTERNAL_SKIP_GUARD")) {
      await emitThought(ctx.client, sid, "Thinking before guard skip.");
      await emitText(ctx.client, sid, "\\n");
      return { stopReason: "end_turn" };
    }

    await emitText(ctx.client, sid, "Normal reply (prompts=" + count + ")");
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
    "utf-8",
  );
  return agentScript;
}

describe("AcpProviderAdapter empty-reply auto-recovery & stopReason propagation", () => {
  it("retries once on whitespace-only reply after thinking/tool use, recovers text, merges usage, and emits stopReason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-empty-rec-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const agentScript = writeMockEmptyReplyAgent(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-empty-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_THINKING_TOOL_WHITESPACE_RECOVER",
      onEvent: (ev) => events.push(ev),
    });

    expect(res.stopReason).toBe("end_turn");
    expect(res.finalText).toBe("Recovered visible reply (prompts=2)");

    // Prior thinking and tool calls are preserved cleanly
    const thinkingTexts = events
      .filter((e): e is Extract<CanonicalTurnEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
      .map((e) => e.text)
      .join("");
    expect(thinkingTexts).toContain("Inspecting repository files");
    expect(events.some((e) => e.type === "tool_start" && e.callId === "tc_read_1")).toBe(true);
    expect(events.some((e) => e.type === "tool_end" && e.callId === "tc_read_1")).toBe(true);

    // Merged round usage (inclusive totals summed, max peakContextTokens, summed costUsd)
    const usageEvents = events.filter(
      (e): e is Extract<CanonicalTurnEvent, { type: "usage" }> => e.type === "usage",
    );
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({
      inputTokens: 2400,
      cachedTokens: 1400,
      outputTokens: 370,
      peakContextTokens: 1500,
    });
    expect(usageEvents[0]!.costUsd).toBeCloseTo(0.015, 6);

    const doneEvents = events.filter(
      (e): e is Extract<CanonicalTurnEvent, { type: "done" }> => e.type === "done",
    );
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({
      type: "done",
      finalText: "Recovered visible reply (prompts=2)",
      stopReason: "end_turn",
    });
  });

  it("caps empty-reply recovery at 1 retry and normalizes lingering whitespace-only finalText to empty string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-empty-cap-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const agentScript = writeMockEmptyReplyAgent(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-empty-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    const events: CanonicalTurnEvent[] = [];
    const res = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_STILL_EMPTY_CAP",
      onEvent: (ev) => events.push(ev),
    });

    // Strictly 2 rounds total (initial + 1 retry), verified via thinking deltas and merged usage
    const thinkingTexts = events
      .filter((e): e is Extract<CanonicalTurnEvent, { type: "thinking_delta" }> => e.type === "thinking_delta")
      .map((e) => e.text);
    expect(thinkingTexts).toEqual(["Thinking round 1", "Thinking round 2"]);

    const usageEvent = events.find(
      (e): e is Extract<CanonicalTurnEvent, { type: "usage" }> => e.type === "usage",
    );
    expect(usageEvent).toMatchObject({
      inputTokens: 200,
      cachedTokens: 40,
      outputTokens: 20,
    });

    expect(res.finalText).toBe("");
    expect(res.stopReason).toBe("end_turn");
    const doneEvent = events.find(
      (e): e is Extract<CanonicalTurnEvent, { type: "done" }> => e.type === "done",
    );
    expect(doneEvent).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "end_turn",
    });
  });

  it("skips retry on cancelled, refusal, permission-rejected, user-decision, external-skip-guard, pre-tool narration, or maxRetries=0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-empty-skip-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const agentScript = writeMockEmptyReplyAgent(dir);

    const adapter = new AcpProviderAdapter({
      id: "mock-empty-acp",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });
    cleanups.push(() => adapter.dispose());

    // 1. cancelled
    const evCancelled: CanonicalTurnEvent[] = [];
    const resCancelled = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_CANCELLED",
      onEvent: (ev) => evCancelled.push(ev),
    });
    expect(resCancelled.stopReason).toBe("cancelled");
    expect(resCancelled.finalText).toBe("");
    expect(evCancelled.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evCancelled.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "cancelled",
    });

    // 2. refusal
    const evRefusal: CanonicalTurnEvent[] = [];
    const resRefusal = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_REFUSAL",
      onEvent: (ev) => evRefusal.push(ev),
    });
    expect(resRefusal.stopReason).toBe("refusal");
    expect(resRefusal.finalText).toBe("");
    expect(evRefusal.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evRefusal.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "refusal",
    });

    // 3. permission rejection
    const evPerm: CanonicalTurnEvent[] = [];
    const resPerm = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_PERMISSION_REJECTED",
      onApprovalRequest: async () => "reject",
      onEvent: (ev) => evPerm.push(ev),
    });
    expect(resPerm.finalText).toBe("");
    expect(evPerm.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evPerm.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "end_turn",
    });

    // 4. user decision tool (nous_ask_decision)
    const evDec: CanonicalTurnEvent[] = [];
    const resDec = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_USER_DECISION_TOOL",
      onEvent: (ev) => evDec.push(ev),
    });
    expect(resDec.finalText).toBe("");
    expect(evDec.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evDec.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "end_turn",
    });

    // 5. external shouldSkipEmptyReplyRecovery guard
    const evGuard: CanonicalTurnEvent[] = [];
    const resGuard = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_EXTERNAL_SKIP_GUARD",
      shouldSkipEmptyReplyRecovery: () => true,
      onEvent: (ev) => evGuard.push(ev),
    });
    expect(resGuard.finalText).toBe("");
    expect(evGuard.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evGuard.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "end_turn",
    });

    // 6. pre-tool narration already emitted -> promoted to finalText, no retry
    const evNarr: CanonicalTurnEvent[] = [];
    const resNarr = await adapter.runTurn({
      cwd: dir,
      prompt: "SCENARIO_PRE_TOOL_NARRATION_ONLY",
      onEvent: (ev) => evNarr.push(ev),
    });
    expect(resNarr.finalText).toBe("Saved your preference.");
    expect(evNarr.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "Saved your preference.",
      stopReason: "end_turn",
    });

    // 7. emptyReplyMaxRetries = 0 disables retry cleanly
    const adapterDisabled = new AcpProviderAdapter(
      {
        id: "mock-empty-acp-disabled",
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      },
      { emptyReplyMaxRetries: 0 },
    );
    cleanups.push(() => adapterDisabled.dispose());

    const evDisabled: CanonicalTurnEvent[] = [];
    const resDisabled = await adapterDisabled.runTurn({
      cwd: dir,
      prompt: "SCENARIO_STILL_EMPTY_CAP",
      onEvent: (ev) => evDisabled.push(ev),
    });
    expect(resDisabled.finalText).toBe("");
    expect(evDisabled.filter((e) => e.type === "thinking_delta")).toHaveLength(1);
    expect(evDisabled.find((e) => e.type === "done")).toMatchObject({
      type: "done",
      finalText: "",
      stopReason: "end_turn",
    });
  });
});
