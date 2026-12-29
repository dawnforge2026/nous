import { describe, expect, it } from "vitest";
import {
  DEFAULT_RECIPE_HOOK_COOLDOWN_MS,
  HubHookDefinitionSchema,
  validateRecipeStagesDag,
  WorkflowRecipeSchema,
} from "./index.js";

describe("WorkflowRecipeSchema & DAG validation", () => {
  it("accepts a valid 3-stage DAG recipe with typed inputs and approvalGate", () => {
    const parsed = WorkflowRecipeSchema.parse({
      slug: "release-gate-pipeline",
      name: "Release Gate Pipeline",
      description: "Audit, approve, and summarize release readiness.",
      inputs: [
        { key: "branch", label: "Branch", type: "string", required: true },
        { key: "retries", label: "Retries", type: "number", defaultValue: "1" },
        { key: "dry_run", label: "Dry Run", type: "boolean", defaultValue: "false" },
        {
          key: "env",
          label: "Target Env",
          type: "select",
          options: ["staging", "prod"],
          defaultValue: "staging",
        },
      ],
      stages: [
        {
          id: "stage1",
          name: "Inspect Diff",
          promptTemplate: "Inspect {{inputs.branch}}",
        },
        {
          id: "stage2",
          name: "Security Gate",
          dependsOn: ["stage1"],
          approvalGate: true,
          approvalPrompt: "Approve release?",
          promptTemplate: "Check {{prev.summary}}",
        },
        {
          id: "stage3",
          name: "Final Summary",
          dependsOn: ["stage2"],
          contextMode: "minimal",
          promptTemplate: "Summarize {{prev.summary}}",
          maxRetries: 1,
        },
      ],
      tags: ["release", "audit"],
    });

    expect(parsed.slug).toBe("release-gate-pipeline");
    expect(parsed.stages).toHaveLength(3);
    expect(parsed.stages[1]?.approvalGate).toBe(true);
  });

  it("rejects cyclic dependsOn graphs (2-node cycle, 3-node cycle, and self-dependency)", () => {
    const selfCycle = WorkflowRecipeSchema.safeParse({
      slug: "self-cycle",
      name: "Self Cycle",
      stages: [{ id: "a", name: "A", dependsOn: ["a"], promptTemplate: "Do A" }],
    });
    expect(selfCycle.success).toBe(false);
    expect(selfCycle.error?.message).toMatch(/cycle/i);

    const twoNodeCycle = WorkflowRecipeSchema.safeParse({
      slug: "two-cycle",
      name: "Two Cycle",
      stages: [
        { id: "a", name: "A", dependsOn: ["b"], promptTemplate: "A" },
        { id: "b", name: "B", dependsOn: ["a"], promptTemplate: "B" },
      ],
    });
    expect(twoNodeCycle.success).toBe(false);
    expect(twoNodeCycle.error?.message).toMatch(/cycle/i);

    const threeNodeIssues = validateRecipeStagesDag([
      { id: "s1", dependsOn: ["s3"] },
      { id: "s2", dependsOn: ["s1"] },
      { id: "s3", dependsOn: ["s2"] },
    ]);
    expect(threeNodeIssues.length).toBeGreaterThan(0);
    expect(threeNodeIssues[0]?.message).toMatch(/cycle/i);
  });

  it("rejects unknown dependencies, duplicate stage IDs, and select inputs without options", () => {
    const unknownDep = WorkflowRecipeSchema.safeParse({
      slug: "unknown-dep",
      name: "Unknown Dep",
      stages: [{ id: "s1", name: "S1", dependsOn: ["missing"], promptTemplate: "Run" }],
    });
    expect(unknownDep.success).toBe(false);

    const dupStages = WorkflowRecipeSchema.safeParse({
      slug: "dup-stages",
      name: "Dup",
      stages: [
        { id: "s1", name: "S1", promptTemplate: "A" },
        { id: "s1", name: "S1b", promptTemplate: "B" },
      ],
    });
    expect(dupStages.success).toBe(false);

    const badSelect = WorkflowRecipeSchema.safeParse({
      slug: "bad-select",
      name: "Bad Select",
      inputs: [{ key: "mode", label: "Mode", type: "select" }],
      stages: [{ id: "s1", name: "S1", promptTemplate: "Run" }],
    });
    expect(badSelect.success).toBe(false);
  });
});

describe("HubHookDefinitionSchema run_recipe observer-only enforcement", () => {
  it("accepts observer run_recipe hook with default cooldownMs >= 60_000", () => {
    const parsed = HubHookDefinitionSchema.parse({
      id: "obs-recipe-1",
      kind: "observer",
      handlerType: "run_recipe",
      events: ["anomaly_detected", "after_turn"],
      recipeConfig: {
        recipeSlug: "incident-triage-playbook",
        inputs: { severity: "sev2" },
      },
    });
    expect(parsed.handlerType).toBe("run_recipe");
    expect(parsed.recipeConfig?.cooldownMs).toBe(DEFAULT_RECIPE_HOOK_COOLDOWN_MS);
    expect(parsed.recipeConfig?.cooldownMs).toBeGreaterThanOrEqual(60_000);
  });

  it("rejects run_recipe on guard hooks or blocking pre-tool/pre-turn events", () => {
    const onGuard = HubHookDefinitionSchema.safeParse({
      id: "bad-guard-recipe",
      kind: "guard",
      handlerType: "run_recipe",
      events: ["before_tool_call"],
      recipeConfig: { recipeSlug: "pr-audit-pipeline" },
    });
    expect(onGuard.success).toBe(false);

    const onBeforeTool = HubHookDefinitionSchema.safeParse({
      id: "bad-before-tool-recipe",
      kind: "observer",
      handlerType: "run_recipe",
      events: ["before_tool_call"],
      recipeConfig: { recipeSlug: "pr-audit-pipeline" },
    });
    expect(onBeforeTool.success).toBe(false);

    const onBeforeTurn = HubHookDefinitionSchema.safeParse({
      id: "bad-before-turn-recipe",
      kind: "observer",
      handlerType: "run_recipe",
      events: ["before_turn"],
      recipeConfig: { recipeSlug: "pr-audit-pipeline" },
    });
    expect(onBeforeTurn.success).toBe(false);
  });
});
