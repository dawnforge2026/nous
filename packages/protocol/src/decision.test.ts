import { describe, expect, it } from "vitest";
import {
  AskDecisionInputSchema,
  CreateDecisionHttpInputSchema,
  DECISION_GRANT_BUNDLE_DEFAULT_TTL_MS,
  DECISION_GRANT_BUNDLE_MAX_TTL_MS,
  DECISION_GRANT_BUNDLE_MIN_TTL_MS,
  DecisionAnswerInputSchema,
  DecisionGrantBundleItemSchema,
  DecisionOptionSchema,
  isSafeGrantBundleRule,
} from "./decision.js";

describe("DecisionGrantBundleItemSchema & DecisionOption.grantBundle", () => {
  it("parses valid Soft L2 grant bundle items and applies default targetScope and 24h ttlMs", () => {
    const parsed = DecisionGrantBundleItemSchema.parse({
      matchedRule: "git_push_feature",
      label: "Push feature branches",
    });
    expect(parsed).toEqual({
      matchedRule: "git_push_feature",
      targetScope: "*",
      ttlMs: DECISION_GRANT_BUNDLE_DEFAULT_TTL_MS,
      label: "Push feature branches",
    });
  });

  it("enforces ttlMs bounds (60s..72h) and max 8 items per option", () => {
    expect(
      DecisionGrantBundleItemSchema.safeParse({
        matchedRule: "rm_recursive_force",
        ttlMs: DECISION_GRANT_BUNDLE_MIN_TTL_MS,
      }).success,
    ).toBe(true);
    expect(
      DecisionGrantBundleItemSchema.safeParse({
        matchedRule: "rm_recursive_force",
        ttlMs: DECISION_GRANT_BUNDLE_MAX_TTL_MS,
      }).success,
    ).toBe(true);
    expect(
      DecisionGrantBundleItemSchema.safeParse({
        matchedRule: "rm_recursive_force",
        ttlMs: DECISION_GRANT_BUNDLE_MIN_TTL_MS - 1,
      }).success,
    ).toBe(false);
    expect(
      DecisionGrantBundleItemSchema.safeParse({
        matchedRule: "rm_recursive_force",
        ttlMs: DECISION_GRANT_BUNDLE_MAX_TTL_MS + 1,
      }).success,
    ).toBe(false);

    const tooMany = Array.from({ length: 9 }, (_, i) => ({
      matchedRule: `hub_tool:soft_rule_${i}`,
    }));
    expect(
      DecisionOptionSchema.safeParse({
        id: "opt_1",
        label: "Approve",
        grantBundle: tooMany,
      }).success,
    ).toBe(false);
  });

  it("rejects wildcard and malformed matchedRule identifiers", () => {
    const invalidRules = [
      "",
      "   ",
      "*",
      "**",
      "git_*",
      "hub_tool:*",
      "all",
      "ANY",
      "rm -rf",
      "rule?one",
      "../escape",
    ];
    for (const rule of invalidRules) {
      expect(isSafeGrantBundleRule(rule), `expected invalid for "${rule}"`).toBe(false);
      expect(
        DecisionGrantBundleItemSchema.safeParse({ matchedRule: rule }).success,
        `expected schema rejection for "${rule}"`,
      ).toBe(false);
    }

    const validRules = [
      "git_push_feature",
      "rm_recursive_force",
      "hub_tool:nous_worktree_remove",
      "hub_tool:nous_browser_act:upload",
      "hub_tool:nous_lifecycle_manage:restart",
      "git_push_dangerous", // passes format check so Hard L2 guard can reject with HARD_L2_CANNOT_BE_BUNDLED
    ];
    for (const rule of validRules) {
      expect(isSafeGrantBundleRule(rule), `expected valid format for "${rule}"`).toBe(true);
      expect(DecisionGrantBundleItemSchema.safeParse({ matchedRule: rule }).success).toBe(true);
    }
  });

  it("remains 100% backward compatible with options without grantBundle and supports skipGrantBundle on answer", () => {
    const legacy = AskDecisionInputSchema.parse({
      title: "Gate 1 Plan",
      question: "Proceed with implementation?",
      options: [{ label: "Approve" }, { label: "Revise" }],
    });
    expect(legacy.options[0]?.grantBundle).toBeUndefined();

    const httpInput = CreateDecisionHttpInputSchema.parse({
      sessionId: "sess_1",
      title: "Gate 1 Plan",
      question: "Approve plan & grant Soft L2 capabilities?",
      options: [
        {
          id: "approve",
          label: "Approve & Execute",
          recommended: true,
          grantBundle: [
            {
              matchedRule: "git_push_feature",
              targetScope: "feat/*",
              ttlMs: 4 * 3_600_000,
              label: "Push feature branch",
            },
          ],
        },
        { id: "reject", label: "Hold" },
      ],
    });
    expect(httpInput.options[0]?.grantBundle?.[0]).toEqual({
      matchedRule: "git_push_feature",
      targetScope: "feat/*",
      ttlMs: 4 * 3_600_000,
      label: "Push feature branch",
    });

    const ans = DecisionAnswerInputSchema.parse({
      selectedOptionIds: ["approve"],
      skipGrantBundle: true,
    });
    expect(ans.skipGrantBundle).toBe(true);
  });
});
