import { describe, expect, it } from "vitest";
import { ThinkingTimer } from "./thinking-timer.js";

describe("ThinkingTimer contiguous segment accumulation", () => {
  it("sums ONLY contiguous thinking segments across [think -> tool(5s) -> think -> text] and excludes tool gaps", () => {
    const timer = new ThinkingTimer();

    // Segment 1: 1000..1600 = 600ms
    timer.onThinkingDelta("Analyzing root cause", 1_000);
    timer.onThinkingDelta(" of rollover race...", 1_600);

    // Intervening 5-second tool execution gap: must close segment 1 at 1600ms
    timer.observeEvent({ type: "tool_start" }, 1_700);
    // (Tool runs from 1_700 to 6_700)

    // Segment 2: 6800..7200 = 400ms
    timer.onThinkingDelta("\nFound MCP handshake timing issue.", 6_800);
    timer.onThinkingDelta(" Drafting fix.", 7_200);

    // Transition to assistant text streaming: closes segment 2 at 7200ms
    timer.observeEvent({ type: "text_delta", text: "Here is the fix." }, 7_300);

    // Finalize at t=9500 (2.2s after text_delta)
    const snap = timer.finalize();
    expect(snap).not.toBeNull();
    expect(snap!.thinkingDurationMs).toBe(1_000); // 600 + 400, NEVER 6200 or 8500!
    expect(snap!.thinkingText).toContain("Analyzing root cause");
    expect(snap!.thinkingText).toContain("Drafting fix.");
  });

  it("handles multiple tool gaps cleanly and bounds buffered text to maxChars", () => {
    const timer = new ThinkingTimer({ maxChars: 24 });
    timer.onThinkingDelta("0123456789", 100);
    timer.onThinkingDelta("abcdefghij", 350); // +250ms
    timer.closeSegment();
    timer.onThinkingDelta("KLMNOPQRSTUVWXYZ", 5_000);
    timer.onThinkingDelta("!", 5_150); // +150ms
    const snap = timer.finalize();
    expect(snap).not.toBeNull();
    expect(snap!.thinkingDurationMs).toBe(400);
    expect(snap!.thinkingText.length).toBe(24);
  });

  it("returns null when no non-whitespace thinking was observed", () => {
    const timer = new ThinkingTimer();
    timer.onThinkingDelta("   \n  ", 1_000);
    expect(timer.finalize()).toBeNull();
  });
});
