import { describe, expect, it } from "vitest";
import {
  CostBudgetCreateInputSchema,
  estimateTokenCostUsd,
  HookEventNameSchema,
  MobilePushEventKindSchema,
  ObservatoryOverviewSchema,
  ObserverHookEventNameSchema,
  resolveModelPricing,
} from "./index.js";

describe("Model USD pricing catalog & CostBudget schemas", () => {
  it("resolves exact, wildcard, provider-prefixed, and context/variant-suffixed models and returns null for unknown models", () => {
    const sonnet = resolveModelPricing("claude-sonnet-4-5-20260929");
    expect(sonnet).not.toBeNull();
    expect(sonnet?.usdPerMillionInput).toBe(3);
    expect(sonnet?.usdPerMillionCachedInput).toBe(0.3);
    expect(sonnet?.usdPerMillionOutput).toBe(15);

    const prefixed = resolveModelPricing("anthropic/claude-opus-4-1");
    expect(prefixed?.usdPerMillionInput).toBe(15);

    // Strips optional context/variant suffixes like `[1m]` and `:thinking`
    expect(resolveModelPricing("claude-sonnet-4-6[1m]")?.usdPerMillionInput).toBe(3);
    expect(resolveModelPricing("anthropic/claude-opus-4-6[1m]:thinking")?.usdPerMillionInput).toBe(15);
    expect(resolveModelPricing("openai/gpt-5.4:high")?.usdPerMillionInput).toBe(1.25);
    expect(resolveModelPricing("google/gemini-2.5-pro[1m]")?.usdPerMillionInput).toBe(1.25);

    const gpt5Mini = resolveModelPricing("openai/gpt-5-mini-2026");
    expect(gpt5Mini?.usdPerMillionInput).toBe(0.25);

    const geminiFlash = resolveModelPricing("google/gemini-2.5-flash");
    expect(geminiFlash?.usdPerMillionInput).toBe(0.15);

    expect(resolveModelPricing("my-custom-unknown-local-llm")).toBeNull();
    expect(resolveModelPricing("[1m]")).toBeNull();
    expect(resolveModelPricing(":thinking")).toBeNull();
    expect(resolveModelPricing("default")).toBeNull();
    expect(resolveModelPricing("")).toBeNull();
  });

  it("parses ObservatoryOverviewSchema partial-coverage pricing metadata cleanly", () => {
    const parsed = ObservatoryOverviewSchema.parse({
      generatedAt: Date.now(),
      tokens: {
        totalInput: 1_000_000,
        totalCached: 500_000,
        totalOutput: 100_000,
        cacheHitRatio: 0.5,
        uncachedInput: 500_000,
        weightedCostUnits: 1_050_000,
        estimatedCostUsd: null,
        knownCostUsd: 1.25,
        costCoverageRatio: 0.25,
        unpricedTokens: { uncachedInput: 400_000, cachedInput: 350_000, output: 75_000 },
        unpricedModels: ["custom-proxy-v1"],
      },
      sessions: { total: 2, byStatus: { idle: 2 } },
      jobs: { total: 2, byState: { succeeded: 2 } },
      drafts: { proposed: 0, applied: 0, rejected: 0 },
      toolStats: [],
      nodes: [],
      dailyUsage: [
        {
          date: "2026-12-30",
          uncachedInput: 500_000,
          cachedInput: 500_000,
          output: 100_000,
          grossInput: 1_000_000,
          steps: 12,
          sessions: 2,
          estimatedCostUsd: null,
          knownCostUsd: 1.25,
          costCoverageRatio: 0.25,
          unpricedTokens: { uncachedInput: 400_000, cachedInput: 350_000, output: 75_000 },
        },
      ],
      byBot: [
        {
          botId: "bot-1",
          name: "MixedBot",
          slug: "mixed-bot",
          sessionCount: 2,
          uncachedInput: 500_000,
          cachedInput: 500_000,
          output: 100_000,
          grossInput: 1_000_000,
          cacheHitRatio: 0.5,
          weightedCostUnits: 1_050_000,
          estimatedCostUsd: null,
          knownCostUsd: 1.25,
          costCoverageRatio: 0.25,
          unpricedTokens: { uncachedInput: 400_000, cachedInput: 350_000, output: 75_000 },
        },
      ],
    });
    expect(parsed.tokens.estimatedCostUsd).toBeNull();
    expect(parsed.tokens.knownCostUsd).toBe(1.25);
    expect(parsed.tokens.costCoverageRatio).toBe(0.25);
    expect(parsed.tokens.unpricedModels).toEqual(["custom-proxy-v1"]);
  });

  it("estimates real USD cost accurately with cached input separation", () => {
    // claude-sonnet-4*: $3/M uncached, $0.3/M cached, $15/M output
    const usd = estimateTokenCostUsd({
      model: "claude-sonnet-4-5",
      inputTokens: 1_000_000, // 400k uncached + 600k cached
      cachedTokens: 600_000,
      outputTokens: 200_000,
    });
    // 0.4 * 3 + 0.6 * 0.3 + 0.2 * 15 = 1.2 + 0.18 + 3.0 = 4.38
    expect(usd).toBe(4.38);

    expect(
      estimateTokenCostUsd({
        model: "unknown-private-model",
        inputTokens: 500_000,
        outputTokens: 100_000,
      }),
    ).toBeNull();
  });

  it("validates CostBudgetCreateInputSchema scope and threshold invariants", () => {
    expect(() =>
      CostBudgetCreateInputSchema.parse({
        scopeType: "global",
        scopeId: "should-not-be-set",
        window: "daily",
        hardLimitUsd: 10,
      }),
    ).toThrow(/must not specify scopeId/i);

    expect(() =>
      CostBudgetCreateInputSchema.parse({
        scopeType: "bot",
        window: "daily",
        hardLimitUsd: 10,
      }),
    ).toThrow(/scopeId is required/i);

    expect(() =>
      CostBudgetCreateInputSchema.parse({
        scopeType: "global",
        window: "monthly",
        softWarnUsd: 25,
        hardLimitUsd: 10,
      }),
    ).toThrow(/softWarnUsd must be less than or equal/i);

    const valid = CostBudgetCreateInputSchema.parse({
      scopeType: "global",
      window: "daily",
      softWarnUsd: 2,
      hardLimitUsd: 5,
      action: "block",
    });
    expect(valid.enabled).toBe(true);
    expect(valid.action).toBe("block");
  });

  it("includes anomaly_critical push kind and proactive observer hook events", () => {
    expect(MobilePushEventKindSchema.parse("anomaly_critical")).toBe("anomaly_critical");
    expect(HookEventNameSchema.parse("anomaly_detected")).toBe("anomaly_detected");
    expect(HookEventNameSchema.parse("budget_threshold_reached")).toBe("budget_threshold_reached");
    expect(ObserverHookEventNameSchema.parse("anomaly_detected")).toBe("anomaly_detected");
    expect(ObserverHookEventNameSchema.parse("budget_threshold_reached")).toBe("budget_threshold_reached");
  });
});
