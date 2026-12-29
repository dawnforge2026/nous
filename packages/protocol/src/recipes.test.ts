import { describe, expect, it } from "vitest";
import {
  DEFAULT_RECIPE_HOOK_COOLDOWN_MS,
  HubHookDefinitionSchema,
  validateRecipeStagesDag,
  WorkflowRecipeRunRequestSchema,
  WorkflowRecipeSchema,
  WorkflowRunSchema,
  WorkflowStageRunSchema,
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
    expect(parsed.stages[0]?.kind).toBe("bot");
    expect(parsed.stages[1]?.approvalGate).toBe(true);
  });

  it("accepts Workflow Engine v2 polymorphic stages (bot|shell|cua_flow|federation|race), overrides, worktreePolicy, and valid ancestor loopBack", () => {
    const parsed = WorkflowRecipeSchema.parse({
      slug: "poly-ci-heal",
      name: "Polymorphic CI & Self-Heal",
      stages: [
        {
          id: "build",
          name: "Run Deterministic Build",
          kind: "shell",
          nodeId: "node-local",
          command: "pnpm test --json",
          cwd: "{{run.worktreePath}}",
          timeoutMs: 30_000,
          outputSchema: { type: "object", required: ["passed"] },
        },
        {
          id: "fix",
          name: "Bot Auto-Fix",
          kind: "bot",
          dependsOn: ["build"],
          provider: "codex-acp",
          model: "gpt-5.4",
          effort: "high",
          worktreePolicy: "inherit_run",
          promptTemplate: "Fix issue: {{stages.build.outputs.error}}",
        },
        {
          id: "verify",
          name: "Re-verify Build",
          kind: "shell",
          dependsOn: ["fix"],
          command: "pnpm test",
          loopBack: {
            targetStageId: "fix",
            whenField: "passed",
            equals: false,
            maxIterations: 2,
          },
        },
        {
          id: "browser-check",
          name: "Compiled Browser Flow",
          kind: "cua_flow",
          dependsOn: ["verify"],
          flowRef: { domain: "browser", slug: "smoke-login", params: { env: "staging" } },
        },
        {
          id: "peer-audit",
          name: "Cross-Hub Federation Audit",
          kind: "federation",
          dependsOn: ["browser-check"],
          federationSpec: {
            peerId: "peer-qa",
            targetBot: "auditor",
            titleTemplate: "Audit {{inputs.branch}}",
            branchTemplate: "feat/audit",
          },
        },
        {
          id: "arena",
          name: "Multi-Lane Race",
          kind: "race",
          dependsOn: ["peer-audit"],
          raceSpec: {
            targets: [
              { botId: "bot-a", model: "gpt-5.4" },
              { botId: "bot-b", model: "claude-opus-4-6" },
            ],
            isolationMode: "auto_isolated",
            blindMode: true,
          },
        },
      ],
    });

    expect(parsed.stages.map((s) => s.kind)).toEqual([
      "shell",
      "bot",
      "shell",
      "cua_flow",
      "federation",
      "race",
    ]);
    expect(parsed.stages[2]?.loopBack?.maxIterations).toBe(2);

    const req = WorkflowRecipeRunRequestSchema.parse({
      sharedWorktreeId: "wt_1",
      sharedWorktreePath: "/repo/wt1",
      parentSessionId: "sess_parent",
      wakeParentOnComplete: true,
    });
    expect(req.sharedWorktreeId).toBe("wt_1");
    expect(req.wakeParentOnComplete).toBe(true);

    const st = WorkflowStageRunSchema.parse({
      stageId: "build",
      stageName: "Build",
      stageIndex: 0,
      status: "completed",
      sessionId: null,
      botId: null,
      decisionId: null,
      approvalGate: false,
      dependsOn: [],
      retryCount: 0,
      maxRetries: 0,
      outputs: { passed: true },
      summaryText: "ok",
      errorText: null,
      startedAt: 1000,
      finishedAt: 2000,
    });
    expect(st.kind).toBe("bot");
    expect(st.iterationCount).toBe(0);
    expect(st.outputs).toEqual({ passed: true });

    const run = WorkflowRunSchema.parse({
      id: "wfrun_1",
      recipeSlug: "poly-ci-heal",
      recipeName: "Poly",
      workstreamId: "ws_1",
      status: "running",
      origin: "manual",
      sharedWorktreeId: "wt_1",
      sharedWorktreePath: "/repo/wt1",
      parentSessionId: "sess_parent",
      wakeParentOnComplete: true,
      inputs: {},
      currentStageId: "build",
      stages: [st],
      createdAt: 1000,
      updatedAt: 2000,
      finishedAt: null,
      errorText: null,
    });
    expect(run.sharedWorktreePath).toBe("/repo/wt1");
  });

  it("rejects missing kind-specific required fields and invalid/cyclic/downstream/sibling/over-capped loopBack", () => {
    // bot without promptTemplate
    expect(
      WorkflowRecipeSchema.safeParse({
        slug: "bad-bot",
        name: "Bad Bot",
        stages: [{ id: "s1", name: "S1", kind: "bot" }],
      }).success,
    ).toBe(false);

    // shell without command
    expect(
      WorkflowRecipeSchema.safeParse({
        slug: "bad-shell",
        name: "Bad Shell",
        stages: [{ id: "s1", name: "S1", kind: "shell" }],
      }).success,
    ).toBe(false);

    // cua_flow without flowRef
    expect(
      WorkflowRecipeSchema.safeParse({
        slug: "bad-flow",
        name: "Bad Flow",
        stages: [{ id: "s1", name: "S1", kind: "cua_flow" }],
      }).success,
    ).toBe(false);

    // federation without federationSpec
    expect(
      WorkflowRecipeSchema.safeParse({
        slug: "bad-fed",
        name: "Bad Fed",
        stages: [{ id: "s1", name: "S1", kind: "federation" }],
      }).success,
    ).toBe(false);

    // race without raceSpec
    expect(
      WorkflowRecipeSchema.safeParse({
        slug: "bad-race",
        name: "Bad Race",
        stages: [{ id: "s1", name: "S1", kind: "race" }],
      }).success,
    ).toBe(false);

    // self loopBack
    const selfLb = WorkflowRecipeSchema.safeParse({
      slug: "self-lb",
      name: "Self LB",
      stages: [
        {
          id: "s1",
          name: "S1",
          kind: "shell",
          command: "echo hi",
          loopBack: { targetStageId: "s1", whenField: "ok", equals: false, maxIterations: 2 },
        },
      ],
    });
    expect(selfLb.success).toBe(false);

    // downstream loopBack (s1 tries to loop back to s2 which depends on s1)
    const downstreamLb = WorkflowRecipeSchema.safeParse({
      slug: "downstream-lb",
      name: "Downstream LB",
      stages: [
        {
          id: "s1",
          name: "S1",
          kind: "shell",
          command: "echo 1",
          loopBack: { targetStageId: "s2", whenField: "ok", equals: false, maxIterations: 2 },
        },
        { id: "s2", name: "S2", kind: "shell", command: "echo 2", dependsOn: ["s1"] },
      ],
    });
    expect(downstreamLb.success).toBe(false);
    expect(downstreamLb.error?.message).toMatch(/strict ancestor/i);

    // unrelated sibling loopBack
    const siblingLb = WorkflowRecipeSchema.safeParse({
      slug: "sibling-lb",
      name: "Sibling LB",
      stages: [
        { id: "s1", name: "S1", kind: "shell", command: "echo 1" },
        {
          id: "s2",
          name: "S2",
          kind: "shell",
          command: "echo 2",
          loopBack: { targetStageId: "s1", whenField: "ok", equals: false, maxIterations: 2 },
        },
      ],
    });
    expect(siblingLb.success).toBe(false);

    // maxIterations > 3 rejected
    const overCapLb = WorkflowRecipeSchema.safeParse({
      slug: "overcap-lb",
      name: "Overcap LB",
      stages: [
        { id: "s1", name: "S1", kind: "shell", command: "echo 1" },
        {
          id: "s2",
          name: "S2",
          kind: "shell",
          command: "echo 2",
          dependsOn: ["s1"],
          loopBack: { targetStageId: "s1", whenField: "ok", equals: false, maxIterations: 4 },
        },
      ],
    });
    expect(overCapLb.success).toBe(false);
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
