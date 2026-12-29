import { describe, expect, it } from "vitest";
import {
  applyMigrationV35,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  SCHEMA_VERSION,
} from "./index.js";

describe("CoreEngine v35 workflow_runs & hook cooldown store", () => {
  it("applies migration v35 idempotently and manages workflow runs, stages, cooldowns, and hook_recipe origin detection", () => {
    const coreDb = new CoreDatabase(":memory:");
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(35);
    applyMigrationV35(coreDb.db);
    applyMigrationV35(coreDb.db);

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
});
