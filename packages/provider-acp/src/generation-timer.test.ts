import { describe, expect, it } from "vitest";
import { GenerationPhaseTimer } from "./generation-timer.js";

describe("GenerationPhaseTimer (pure LLM generationMs & ttftMs telemetry)", () => {
  it("measures TTFT and pure generation time for a single continuous streaming turn", () => {
    const t0 = 1_700_000_000_000;
    const timer = new GenerationPhaseTimer(t0);

    // First token arrives 1200ms after dispatch
    timer.onTokenDelta(t0 + 1_200);
    timer.onTokenDelta(t0 + 2_200);
    timer.onTokenDelta(t0 + 3_200);

    // Turn finishes 50ms after final delta
    const res = timer.finish(t0 + 3_250);
    expect(res.ttftMs).toBe(1_200);
    // 2000ms span + 50ms tail (within 150ms cap)
    expect(res.generationMs).toBe(2_050);
  });

  it("strictly excludes tool execution and L2 approval waits across multi-step agent turns", () => {
    const t0 = 1_700_000_000_000;
    const timer = new GenerationPhaseTimer(t0);

    // Burst 1: thinking + tool plan (1.4s TTFT, streams for 2.0s)
    timer.onTokenDelta(t0 + 1_400);
    timer.onTokenDelta(t0 + 2_400);
    timer.onTokenDelta(t0 + 3_400);

    // Tool call starts -> pauses generation burst; tool + L2 approval wait lasts 25 seconds!
    timer.pauseForExternalWait(t0 + 3_420);

    // Burst 2: after 25s tool/approval wait, model streams final answer for 3.0s
    timer.onTokenDelta(t0 + 28_420);
    timer.onTokenDelta(t0 + 29_920);
    timer.onTokenDelta(t0 + 31_420);

    // Turn completes 100ms after final token (total wall clock: 31.52s)
    const res = timer.finish(t0 + 31_520);
    expect(res.ttftMs).toBe(1_400);
    // Burst 1 = 2000 + 20 = 2020ms; Burst 2 = 3000 + 100 = 3100ms; total pure gen = 5120ms (NOT 31520ms!)
    expect(res.generationMs).toBe(5_120);
  });

  it("omits generationMs and ttftMs honestly when zero deltas were streamed", () => {
    const t0 = 1_700_000_000_000;
    const timer = new GenerationPhaseTimer(t0);
    const res = timer.finish(t0 + 5_000);
    expect(res.ttftMs).toBeUndefined();
    expect(res.generationMs).toBeUndefined();
  });

  it("caps single-chunk burst tail so brief replies never absorb long teardown waits", () => {
    const t0 = 1_700_000_000_000;
    const timer = new GenerationPhaseTimer(t0);
    timer.onTokenDelta(t0 + 800);
    // Suppose 10s elapsed before turn finished with no further tokens
    const res = timer.finish(t0 + 10_800);
    expect(res.ttftMs).toBe(800);
    expect(res.generationMs).toBe(250);
  });
});
