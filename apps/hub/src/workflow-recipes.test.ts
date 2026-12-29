import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

const hubs: HubServer[] = [];

async function startTestHub(): Promise<{ hub: HubServer; baseUrl: string; authHeaders: Record<string, string> }> {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    outboxPollMs: 50,
    cronTickMs: 60_000,
    anomalyScanIntervalMs: 0,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    dbMaintenanceIntervalMs: 0,
  });
  hubs.push(hub);
  await hub.start();
  await hub.knowledge.init();

  // Seed online node & default bot
  hub.orchestrator.upsertNode({
    id: "node-local",
    name: "Local Node",
    platform: "linux",
    arch: "x64",
    publicKey: "test-pub-key",
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    status: "online",
  });
  hub.orchestrator.createBot({
    id: "bot-worker",
    name: "Worker Bot",
    slug: "worker-bot",
    defaultNodeId: "node-local",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: process.cwd(),
    permissionPolicy: "L1",
  });

  return {
    hub,
    baseUrl: hub.baseUrl,
    authHeaders: {
      Authorization: `Bearer ${hub.apiToken}`,
      "Content-Type": "application/json",
    },
  };
}

function emitStageAssistantFinal(hub: HubServer, sessionId: string, text: string): void {
  const active = hub.orchestrator.getActiveRun(sessionId);
  const sess = hub.orchestrator.getSession(sessionId)!;
  hub.orchestrator.ingestTurnEvent({
    sessionId,
    runId: active?.runId ?? `run_mock_${Date.now()}`,
    generation: active?.generation ?? sess.generation,
    event: {
      type: "done",
      finalText: text,
    },
  });
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(async () => {
  while (hubs.length > 0) {
    const hub = hubs.pop()!;
    await hub.stop();
  }
});

describe("Hub Workflow Recipes multi-stage execution, secret-guard & hook loop-breaker", () => {
  it("runs a 3-stage recipe (stage1 -> stage2 [approvalGate] -> stage3) with Needs You gate and clean completion", async () => {
    const { hub, baseUrl, authHeaders } = await startTestHub();

    // 1. Built-in recipes are listed
    const listRes = await fetch(`${baseUrl}/api/v1/recipes`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { recipes: Array<{ slug: string; builtin?: boolean }> };
    expect(listBody.recipes.some((r) => r.slug === "pr-audit-pipeline" && r.builtin)).toBe(true);

    // 2. Rejects cyclic recipe and secret literal
    const cyclicRes = await fetch(`${baseUrl}/api/v1/recipes/bad-cycle`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "bad-cycle",
        name: "Bad Cycle",
        stages: [
          { id: "a", name: "A", dependsOn: ["b"], promptTemplate: "A" },
          { id: "b", name: "B", dependsOn: ["a"], promptTemplate: "B" },
        ],
      }),
    });
    expect(cyclicRes.status).toBe(400);

    const syntheticKey = ["sk", "-ant-api03-", "secretvalue1234567890"].join("");
    const secretRes = await fetch(`${baseUrl}/api/v1/recipes/bad-secret`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "bad-secret",
        name: "Bad Secret",
        stages: [
          {
            id: "s1",
            name: "S1",
            promptTemplate: `Token ${syntheticKey}`,
          },
        ],
      }),
    });
    expect(secretRes.status).toBe(400);
    const secretBody = (await secretRes.json()) as { error: string };
    expect(secretBody.error).toBe("SECRET_DETECTED");

    // 3. Save a 3-stage recipe (stage1 -> stage2 [approvalGate: true] -> stage3)
    const saveRes = await fetch(`${baseUrl}/api/v1/recipes/three-stage-gate`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "three-stage-gate",
        name: "Three Stage Gated Pipeline",
        description: "End-to-end gated workflow",
        inputs: [{ key: "target", label: "Target", type: "string", required: true }],
        stages: [
          {
            id: "stage1",
            name: "Collect Context",
            botSlug: "worker-bot",
            promptTemplate: "Analyze {{inputs.target}}",
          },
          {
            id: "stage2",
            name: "Gated Verification",
            botSlug: "worker-bot",
            dependsOn: ["stage1"],
            approvalGate: true,
            approvalPrompt: "Approve Stage 2 findings to proceed to Stage 3?",
            promptTemplate: "Verify based on: {{prev.summary}}",
          },
          {
            id: "stage3",
            name: "Final Publish",
            botSlug: "worker-bot",
            dependsOn: ["stage2"],
            promptTemplate: "Finalize using: {{prev.summary}}",
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);

    // 4. Launch recipe run
    const runRes = await fetch(`${baseUrl}/api/v1/recipes/three-stage-gate/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ inputs: { target: "branch-alpha" } }),
    });
    expect(runRes.status).toBe(201);
    const { run: initialRun } = (await runRes.json()) as {
      run: {
        id: string;
        status: string;
        stages: Array<{ stageId: string; status: string; sessionId: string | null; decisionId: string | null }>;
      };
    };
    expect(initialRun.status).toBe("running");
    expect(initialRun.stages[0]?.status).toBe("running");
    expect(initialRun.stages[0]?.sessionId).toBeTruthy();

    // 5. Complete Stage 1 -> Stage 2 automatically launches with interpolated {{prev.summary}}
    emitStageAssistantFinal(hub, initialRun.stages[0]!.sessionId!, "Stage1 found 0 blockers.");

    const stage2Running = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(initialRun.id);
      return r?.stages[1]?.status === "running" && r.stages[1].sessionId ? r : null;
    });
    expect(stage2Running.stages[0]?.status).toBe("completed");
    const stage2Events = hub.orchestrator.listSessionEvents(stage2Running.stages[1]!.sessionId!);
    const stage2UserMsg = stage2Events.find((e) => e.kind === "user_msg");
    expect(JSON.stringify(stage2UserMsg?.payload)).toContain("Stage1 found 0 blockers.");

    // 6. Complete Stage 2 -> pauses in waiting_gate AND creates Needs You decision_request
    emitStageAssistantFinal(hub, stage2Running.stages[1]!.sessionId!, "Stage2 audit PASSED.");

    const waitingGateRun = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(initialRun.id);
      return r?.status === "waiting_gate" ? r : null;
    });
    expect(waitingGateRun.stages[1]?.status).toBe("waiting_gate");
    expect(waitingGateRun.stages[1]?.decisionId).toBeTruthy();
    expect(waitingGateRun.stages[2]?.status).toBe("pending");

    const pendingDecisions = hub.orchestrator.listPendingDecisions({
      sessionId: stage2Running.stages[1]!.sessionId!,
    });
    expect(pendingDecisions.some((d) => d.id === waitingGateRun.stages[1]!.decisionId)).toBe(true);

    // 7. Approve gate -> resolves Needs You decision & launches Stage 3
    const approveRes = await fetch(
      `${baseUrl}/api/v1/recipe-runs/${initialRun.id}/approve-gate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ note: "Looks good, ship Stage 3" }),
      },
    );
    expect(approveRes.status).toBe(200);
    const { run: afterApprove } = (await approveRes.json()) as {
      run: {
        status: string;
        stages: Array<{ stageId: string; status: string; sessionId: string | null }>;
      };
    };
    expect(afterApprove.status).toBe("running");
    expect(afterApprove.stages[1]?.status).toBe("completed");
    expect(afterApprove.stages[2]?.status).toBe("running");
    expect(afterApprove.stages[2]?.sessionId).toBeTruthy();

    // Pending decision is cleared cleanly
    const afterDecisions = hub.orchestrator.listPendingDecisions({
      sessionId: stage2Running.stages[1]!.sessionId!,
    });
    expect(afterDecisions).toHaveLength(0);

    // 8. Complete Stage 3 -> entire run completes cleanly
    emitStageAssistantFinal(hub, afterApprove.stages[2]!.sessionId!, "Stage3 published.");

    const completedRun = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(initialRun.id);
      return r?.status === "completed" ? r : null;
    });
    expect(completedRun.stages.every((s) => s.status === "completed")).toBe(true);
    expect(completedRun.finishedAt).toBeGreaterThan(0);
  });

  it("enforces observer-only run_recipe hooks, cooldownMs throttling, and maxDepth=1 loop breaker", async () => {
    const { hub, baseUrl, authHeaders } = await startTestHub();

    // 1. Save a single-stage recipe for hook trigger testing
    await hub.knowledge.saveRecipe({
      slug: "auto-followup",
      name: "Auto Followup",
      description: "Triggered by observer hook",
      inputs: [],
      stages: [{ id: "s1", name: "Followup", botSlug: "worker-bot", promptTemplate: "Handle event" }],
    });

    // 2. Reject run_recipe on guard / before_tool_call via HTTP API
    const badHookRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "bad-guard-recipe",
        kind: "guard",
        handlerType: "run_recipe",
        events: ["before_tool_call"],
        recipeConfig: { recipeSlug: "auto-followup", cooldownMs: 60_000 },
      }),
    });
    expect(badHookRes.status).toBe(400);

    // 3. Register valid observer run_recipe hook with 60s cooldown
    const okHookRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-auto-followup",
        name: "Auto Followup on Turn",
        kind: "observer",
        handlerType: "run_recipe",
        events: ["after_turn"],
        recipeConfig: { recipeSlug: "auto-followup", cooldownMs: 60_000 },
      }),
    });
    expect(okHookRes.status).toBe(201);

    // Create a normal manual session and emit after_turn -> triggers recipe ONCE
    const normalSess = hub.orchestrator.createSession({
      botId: "bot-worker",
      nodeId: "node-local",
      title: "Manual Session",
    });
    hub.hooks.dispatchObserver("after_turn", {
      sessionId: normalSess.id,
      botId: "bot-worker",
      payload: { kind: "assistant_final" },
    });
    await hub.hooks.flushObservers();

    const runsAfterFirst = hub.orchestrator.listWorkflowRuns({ recipeSlug: "auto-followup" });
    expect(runsAfterFirst).toHaveLength(1);
    const triggeredRun = runsAfterFirst[0]!;
    expect(triggeredRun.origin).toBe("hook_recipe");
    expect(triggeredRun.triggerHookId).toBe("obs-auto-followup");
    const hookSessionId = triggeredRun.stages[0]!.sessionId!;
    expect(hookSessionId).toBeTruthy();

    // 4. Rapid second trigger from manual session is blocked by cooldownMs
    hub.hooks.dispatchObserver("after_turn", {
      sessionId: normalSess.id,
      botId: "bot-worker",
      payload: { kind: "assistant_final" },
    });
    await hub.hooks.flushObservers();

    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "auto-followup" })).toHaveLength(1);
    const hookAudit1 = hub.orchestrator.listHookRuns({ hookId: "obs-auto-followup", limit: 10 });
    expect(hookAudit1.runs.some((r) => (r.reason ?? "").includes("cooldownMs"))).toBe(true);

    // 5. Register a SECOND observer run_recipe hook (fresh cooldown!) and emit after_turn
    //    from the `origin === "hook_recipe"` session -> MUST BE BLOCKED by maxDepth=1 loop breaker!
    const secondHookRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-second-recipe",
        name: "Second Recipe Hook",
        kind: "observer",
        handlerType: "run_recipe",
        events: ["after_turn"],
        recipeConfig: { recipeSlug: "auto-followup", cooldownMs: 100 },
      }),
    });
    expect(secondHookRes.status).toBe(201);

    // Completing the hook_recipe stage emits assistant_final -> Hub dispatches after_turn observer hooks
    emitStageAssistantFinal(hub, hookSessionId, "Hook recipe stage completed.");
    await hub.hooks.flushObservers();

    // Strict maxDepth=1 guarantee: NO second workflow run was spawned!
    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "auto-followup" })).toHaveLength(1);
    const secondHookAudit = hub.orchestrator.listHookRuns({
      hookId: "obs-second-recipe",
      limit: 10,
    });
    expect(secondHookAudit.runs.some((r) => (r.reason ?? "").includes("maxDepth=1"))).toBe(true);
  });
});
