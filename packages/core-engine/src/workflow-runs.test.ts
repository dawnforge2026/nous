import { describe, expect, it } from "vitest";
import {
  applyMigrationV38,
  applyMigrationV39,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("CoreEngine v38/v39 workflow_runs, v2 polymorphic stages, loopBack & hook cooldown store", () => {
  it("applies migration v38 & v39 idempotently and manages workflow runs, stages, cooldowns, and hook_recipe origin detection", () => {
    const coreDb = new CoreDatabase(":memory:");
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(39);
    applyMigrationV38(coreDb.db);
    applyMigrationV39(coreDb.db);
    applyMigrationV39(coreDb.db);

    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus);

    const ws = orch.createWorkstream({ title: "Recipe Test WS", briefMd: "Brief" });
    const run = orch.createWorkflowRun({
      recipe: {
        slug: "three-step",
        name: "Three Step",
        description: "",
        inputs: [],
        stages: [
          { id: "s1", name: "Stage 1", promptTemplate: "Step 1" },
          { id: "s2", name: "Stage 2", dependsOn: ["s1"], approvalGate: true, promptTemplate: "Step 2" },
          { id: "s3", name: "Stage 3", dependsOn: ["s2"], promptTemplate: "Step 3" },
        ],
      },
      workstreamId: ws.id,
      origin: "hook_recipe",
      triggerHookId: "hook-1",
      inputs: { target: "demo" },
    });

    expect(run.status).toBe("running");
    expect(run.origin).toBe("hook_recipe");
    expect(run.stages).toHaveLength(3);
    expect(run.stages[0]?.kind).toBe("bot");
    expect(run.stages[0]?.iterationCount).toBe(0);
    expect(run.stages[0]?.outputs).toBeNull();
    expect(orch.isHookRecipeOrigin({ workstreamId: ws.id })).toBe(true);

    // Stage transition + session binding
    const updated = orch.updateWorkflowStageRun(run.id, "s1", {
      status: "running",
      sessionId: "sess_stage1",
      botId: "bot_1",
      startedAt: 1000,
    });
    expect(updated.stages[0]?.status).toBe("running");
    expect(orch.isHookRecipeOrigin({ sessionId: "sess_stage1" })).toBe(true);
    expect(orch.findWorkflowRunBySessionId("sess_stage1")?.stage.stageId).toBe("s1");

    // Atomic cooldown check
    const c1 = orch.tryAcquireWorkflowHookCooldown("hook-1", 60_000, 10_000);
    expect(c1.allowed).toBe(true);
    const c2 = orch.tryAcquireWorkflowHookCooldown("hook-1", 60_000, 20_000);
    expect(c2.allowed).toBe(false);
    expect(c2.remainingMs).toBe(50_000);
    const c3 = orch.tryAcquireWorkflowHookCooldown("hook-1", 60_000, 70_001);
    expect(c3.allowed).toBe(true);

    // Cancel workflow run
    const cancelled = orch.cancelWorkflowRun(run.id, { reason: "Test cancel" });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.stages.every((s) => s.status === "cancelled")).toBe(true);

    coreDb.close();
  });

  it("persists v39 shared worktree, parent wakeup, stage kind/outputs, and resets target + downstream stages transactionally on resetStagesForLoopBack", () => {
    const coreDb = new CoreDatabase(":memory:");
    const eventBus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, eventBus, {
      redactSecrets: (s) => s.replace(/SECRET_[A-Z0-9]+/g, "[REDACTED]"),
    });

    const ws = orch.createWorkstream({ title: "V2 LoopBack WS", briefMd: "Brief" });
    const run = orch.createWorkflowRun({
      recipe: {
        slug: "v2-loop",
        name: "V2 Loop",
        stages: [
          { id: "setup", name: "Setup", kind: "shell", command: "echo setup" },
          { id: "fix", name: "Fix", kind: "bot", dependsOn: ["setup"], promptTemplate: "Fix" },
          {
            id: "check",
            name: "Check",
            kind: "shell",
            dependsOn: ["fix"],
            command: "echo check",
            loopBack: {
              targetStageId: "fix",
              whenField: "passed",
              equals: false,
              maxIterations: 2,
            },
          },
          { id: "ship", name: "Ship", kind: "bot", dependsOn: ["check"], promptTemplate: "Ship" },
        ],
      },
      workstreamId: ws.id,
      sharedWorktreeId: "wt_shared_1",
      sharedWorktreePath: "/repo/wt-shared",
      parentSessionId: "sess_parent_1",
      wakeParentOnComplete: true,
    });

    expect(run.sharedWorktreeId).toBe("wt_shared_1");
    expect(run.sharedWorktreePath).toBe("/repo/wt-shared");
    expect(run.parentSessionId).toBe("sess_parent_1");
    expect(run.wakeParentOnComplete).toBe(true);
    expect(run.stages.map((s) => s.kind)).toEqual(["shell", "bot", "shell", "bot"]);

    // Complete setup, fix, and check (with redacted secret in outputs)
    orch.updateWorkflowStageRun(run.id, "setup", {
      status: "completed",
      outputs: { baseSha: "abc123", token: "SECRET_TOKEN999" },
      summaryText: "setup done",
      startedAt: 100,
      finishedAt: 200,
    });
    orch.updateWorkflowStageRun(run.id, "fix", {
      status: "completed",
      sessionId: "sess_fix_1",
      outputs: { patched: true },
      summaryText: "fix 1",
      startedAt: 200,
      finishedAt: 300,
    });
    orch.updateWorkflowStageRun(run.id, "check", {
      status: "completed",
      outputs: { passed: false, reason: "lint failed" },
      summaryText: "check failed",
      startedAt: 300,
      finishedAt: 400,
    });

    const beforeReset = orch.getWorkflowRun(run.id)!;
    expect(beforeReset.stages[0]?.outputs).toEqual({ baseSha: "abc123", token: "[REDACTED]" });

    // Trigger loopBack from check -> fix
    const lb1 = orch.resetStagesForLoopBack(run.id, "fix", "check", { now: 500 });
    expect(lb1.iterationCount).toBe(1);
    expect(lb1.resetStageIds).toEqual(["fix", "check", "ship"]);
    // Upstream `setup` stays completed & keeps its outputs!
    expect(lb1.run.stages[0]?.status).toBe("completed");
    expect(lb1.run.stages[0]?.outputs).toEqual({ baseSha: "abc123", token: "[REDACTED]" });
    // `fix`, `check`, `ship` are reset to pending; iterationCount incremented on `fix` and `check`
    expect(lb1.run.stages[1]?.status).toBe("pending");
    expect(lb1.run.stages[1]?.sessionId).toBeNull();
    expect(lb1.run.stages[1]?.outputs).toBeNull();
    expect(lb1.run.stages[1]?.iterationCount).toBe(1);
    expect(lb1.run.stages[2]?.status).toBe("pending");
    expect(lb1.run.stages[2]?.outputs).toBeNull();
    expect(lb1.run.stages[2]?.iterationCount).toBe(1);
    expect(lb1.run.stages[3]?.status).toBe("pending");
    expect(lb1.run.currentStageId).toBe("fix");

    // Second loopBack increments iterationCount cleanly to 2
    const lb2 = orch.resetStagesForLoopBack(run.id, "fix", "check", { now: 600 });
    expect(lb2.iterationCount).toBe(2);
    expect(lb2.run.stages[2]?.iterationCount).toBe(2);

    coreDb.close();
  });
});
