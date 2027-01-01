import { afterEach, describe, expect, it, vi } from "vitest";
import { MOBILE_CUA_JSONRPC_ERROR_CODES } from "@nous/protocol";
import type { HubContext } from "./context.js";
import { DesktopCuaHubError, NodeRpcError } from "./desktop-cua-helpers.js";
import { HubServer } from "./hub-server.js";
import {
  extractStructuredStageOutputs,
  interpolateRecipePrompt,
} from "./services/recipe-runner.js";

function getHubCtx(hub: HubServer): HubContext {
  return (hub as unknown as { ctx: HubContext }).ctx;
}

function mockNodeRpc(
  hub: HubServer,
  handler: (
    nodeId: string,
    method: string,
    params: unknown,
  ) => Promise<unknown> | unknown,
) {
  const { nodeBridge } = getHubCtx(hub);
  const orig = nodeBridge.callNodeRpc.bind(nodeBridge);
  return vi.spyOn(nodeBridge, "callNodeRpc").mockImplementation(async (nodeId, method, params, opts) => {
    const custom = await handler(nodeId, method, params);
    if (custom !== undefined) {
      return custom as never;
    }
    return await orig(nodeId, method, params, opts);
  });
}

async function invokeMcpOk<T>(
  hub: HubServer,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<T> {
  const out = await hub.tools.invokeTool(sessionId, toolName, args);
  expect(out.ok).toBe(true);
  return out.result as T;
}

const hubs: HubServer[] = [];

async function startTestHub(): Promise<{
  hub: HubServer;
  baseUrl: string;
  authHeaders: Record<string, string>;
}> {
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
      acpProviders: ["codex-acp", "claude-acp"],
      herdrCore: false,
      agentBrowser: true,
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
  vi.restoreAllMocks();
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
    const listBody = (await listRes.json()) as {
      recipes: Array<{ slug: string; builtin?: boolean }>;
    };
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
        stages: Array<{
          stageId: string;
          status: string;
          sessionId: string | null;
          decisionId: string | null;
        }>;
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

describe("Workflow Engine v2: polymorphic stages, typed outputs, shared worktree, bounded loopBack & MCP tools", () => {
  it("interpolates stages.*.outputs.*, run.worktreePath, run.workstreamId and extracts redacted JSON outputs", () => {
    const prompt = interpolateRecipePrompt(
      "Worktree={{run.worktreePath}} WS={{run.workstreamId}} Foo={{stages.s1.outputs.foo}} Nested={{stages.s1.outputs.meta.count}}",
      {
        inputs: { branch: "main" },
        prevSummary: "prev",
        stageSummaries: { s1: "done" },
        stageOutputs: { s1: { foo: "bar", meta: { count: 7 } } },
        runWorktreePath: "/repo/wt-42",
        runWorkstreamId: "ws_42",
      },
    );
    expect(prompt).toBe("Worktree=/repo/wt-42 WS=ws_42 Foo=bar Nested=7");

    const syntheticSecret = ["sk", "-ant-api03-", "verysecretvalue999999"].join("");
    const fromBot = extractStructuredStageOutputs(
      `First draft:\n\`\`\`json\n{"foo":"old"}\n\`\`\`\nFinal:\n\`\`\`json\n{"foo":"final","key":"${syntheticSecret}"}\n\`\`\``,
      { allowPlainJson: false },
    );
    expect(fromBot?.foo).toBe("final");
    expect(String(fromBot?.key)).not.toContain(syntheticSecret);

    const fromShell = extractStructuredStageOutputs(
      `running tests...\n2 passed\n{"passed":true,"foo":"from-shell"}`,
      { allowPlainJson: true },
    );
    expect(fromShell).toEqual({ passed: true, foo: "from-shell" });
  });

  it("executes 0-LLM shell stage -> bot stage with {{stages.s1.outputs.foo}}, shared worktree cwd, and stage provider/model/effort overrides", async () => {
    const { hub, baseUrl, authHeaders } = await startTestHub();
    const rpcSpy = mockNodeRpc(hub, (_nodeId, method, params) => {
      if (method === "host.exec") {
        const p = params as { cwd: string; args: string[] };
        return {
          exitCode: 0,
          stdout: `ran in ${p.cwd}\n{"foo":"delta-99","passed":true}\n`,
          stderr: "",
          timedOut: false,
          aborted: false,
          durationMs: 12,
        };
      }
      if (method === "git.checkpoint") {
        return { skipped: true };
      }
      return undefined;
    });

    await hub.knowledge.saveRecipe({
      slug: "shell-to-bot",
      name: "Shell To Bot",
      stages: [
        {
          id: "s1",
          name: "Inspect Repo",
          kind: "shell",
          nodeId: "node-local",
          command: "echo checking {{run.worktreePath}}",
          timeoutMs: 15_000,
        },
        {
          id: "s2",
          name: "Synthesize",
          kind: "bot",
          botSlug: "worker-bot",
          dependsOn: ["s1"],
          provider: "claude-acp",
          model: "claude-sonnet-4-6",
          effort: "high",
          worktreePolicy: "inherit_run",
          promptTemplate: "Found foo={{stages.s1.outputs.foo}} at {{run.worktreePath}}",
        },
      ],
    });

    const runRes = await fetch(`${baseUrl}/api/v1/recipes/shell-to-bot/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        sharedWorktreeId: "wt_shared_99",
        sharedWorktreePath: "/tmp/wt-shared-99",
      }),
    });
    expect(runRes.status).toBe(201);
    const { run } = (await runRes.json()) as { run: import("@nous/protocol").WorkflowRun };

    // Shell stage ran with 0 LLM sessions and completed synchronously!
    expect(rpcSpy).toHaveBeenCalledWith(
      "node-local",
      "host.exec",
      expect.objectContaining({ cwd: "/tmp/wt-shared-99" }),
      expect.anything(),
    );
    expect(run.stages[0]?.kind).toBe("shell");
    expect(run.stages[0]?.status).toBe("completed");
    expect(run.stages[0]?.sessionId).toBeNull();
    expect(run.stages[0]?.outputs).toEqual({ foo: "delta-99", passed: true });

    // Bot stage launched with interpolated outputs, shared worktree, and provider/model/effort override!
    expect(run.stages[1]?.status).toBe("running");
    const s2SessId = run.stages[1]!.sessionId!;
    const s2Sess = hub.orchestrator.getSession(s2SessId)!;
    expect(s2Sess.provider).toBe("claude-acp");
    expect(s2Sess.model).toBe("claude-sonnet-4-6");
    expect(s2Sess.effort).toBe("high");
    expect(s2Sess.worktreeId).toBe("wt_shared_99");
    expect(s2Sess.worktreePath).toBe("/tmp/wt-shared-99");

    const s2Events = hub.orchestrator.listSessionEvents(s2SessId);
    const s2UserMsg = s2Events.find((e) => e.kind === "user_msg");
    expect(JSON.stringify(s2UserMsg?.payload)).toContain(
      "Found foo=delta-99 at /tmp/wt-shared-99",
    );

    // Bot emits structured JSON block -> persisted to s2.outputs
    emitStageAssistantFinal(hub, s2SessId, 'Done!\n```json\n{"verdict":"ready"}\n```');
    const doneRun = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(run.id);
      return r?.status === "completed" ? r : null;
    });
    expect(doneRun.stages[1]?.outputs).toEqual({ verdict: "ready" });
  });

  it("executes bounded self-healing loopBack (recovers on retry, and terminates cleanly when maxIterations cap is hit)", async () => {
    const { hub } = await startTestHub();

    // Case A: recovers on 2nd attempt
    let checkCallsA = 0;
    mockNodeRpc(hub, (_nodeId, method) => {
      if (method === "host.exec") {
        checkCallsA += 1;
        if (checkCallsA === 1) {
          return {
            exitCode: 1,
            stdout: '{"passed":false,"failure":"typecheck error on line 10"}\n',
            stderr: "tsc failed",
            timedOut: false,
            aborted: false,
            durationMs: 10,
          };
        }
        return {
          exitCode: 0,
          stdout: '{"passed":true}\n',
          stderr: "",
          timedOut: false,
          aborted: false,
          durationMs: 10,
        };
      }
      return undefined;
    });

    await hub.knowledge.saveRecipe({
      slug: "bounded-heal",
      name: "Bounded Heal",
      stages: [
        {
          id: "fix",
          name: "Fix Code",
          kind: "bot",
          botSlug: "worker-bot",
          promptTemplate: "Fix the bug",
        },
        {
          id: "verify",
          name: "Run Tests",
          kind: "shell",
          nodeId: "node-local",
          dependsOn: ["fix"],
          command: "pnpm test",
          loopBack: {
            targetStageId: "fix",
            whenField: "passed",
            equals: false,
            maxIterations: 2,
          },
        },
      ],
    });

    const runA = await getHubCtx(hub).services.recipeRunner.startRecipeRun({ slug: "bounded-heal" });
    expect(runA.stages[0]?.status).toBe("running");
    const fixSess1 = runA.stages[0]!.sessionId!;

    // Pass 1: bot finishes -> verify fails -> triggers loopBack #1 -> relaunches fix with LOOPBACK_FEEDBACK
    emitStageAssistantFinal(hub, fixSess1, "Attempt 1 patch");

    const afterLoop1 = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(runA.id);
      return r?.stages[0]?.status === "running" &&
        r.stages[0].sessionId &&
        r.stages[0].sessionId !== fixSess1
        ? r
        : null;
    });
    expect(afterLoop1.stages[1]?.iterationCount).toBe(1);
    const fixSess2 = afterLoop1.stages[0]!.sessionId!;
    const fix2Events = hub.orchestrator.listSessionEvents(fixSess2);
    expect(JSON.stringify(fix2Events.find((e) => e.kind === "user_msg")?.payload)).toContain(
      "[LOOPBACK_FEEDBACK]",
    );
    expect(JSON.stringify(fix2Events.find((e) => e.kind === "user_msg")?.payload)).toContain(
      "typecheck error on line 10",
    );

    // Pass 2: bot finishes -> verify succeeds -> run completes!
    emitStageAssistantFinal(hub, fixSess2, "Attempt 2 patch");
    const completedA = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(runA.id);
      return r?.status === "completed" ? r : null;
    });
    expect(completedA.stages[1]?.outputs).toEqual({ passed: true });
    expect(completedA.stages[1]?.iterationCount).toBe(1);
    expect(checkCallsA).toBe(2);

    // Case B: verify ALWAYS returns passed: false -> executes exactly 2 loopBacks (3 total attempts) then FAILS cleanly
    vi.restoreAllMocks();
    let checkCallsB = 0;
    mockNodeRpc(hub, (_nodeId, method) => {
      if (method === "host.exec") {
        checkCallsB += 1;
        return {
          exitCode: 0,
          stdout: `{"passed":false,"attempt":${checkCallsB}}\n`,
          stderr: "",
          timedOut: false,
          aborted: false,
          durationMs: 5,
        };
      }
      return undefined;
    });

    const runB = await getHubCtx(hub).services.recipeRunner.startRecipeRun({ slug: "bounded-heal" });
    let prevFixSess = runB.stages[0]!.sessionId!;
    // Attempt 1 -> loopBack #1
    emitStageAssistantFinal(hub, prevFixSess, "Fix attempt 1");
    const rB1 = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(runB.id);
      return r?.stages[0]?.status === "running" &&
        r.stages[0].sessionId &&
        r.stages[0].sessionId !== prevFixSess
        ? r
        : null;
    });
    prevFixSess = rB1.stages[0]!.sessionId!;

    // Attempt 2 -> loopBack #2
    emitStageAssistantFinal(hub, prevFixSess, "Fix attempt 2");
    const rB2 = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(runB.id);
      return r?.stages[0]?.status === "running" &&
        r.stages[0].sessionId &&
        r.stages[0].sessionId !== prevFixSess
        ? r
        : null;
    });
    prevFixSess = rB2.stages[0]!.sessionId!;

    // Attempt 3 -> iterationCount === 2 === maxIterations -> terminates cleanly as FAILED!
    emitStageAssistantFinal(hub, prevFixSess, "Fix attempt 3");
    const failedB = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(runB.id);
      return r?.status === "failed" ? r : null;
    });
    expect(checkCallsB).toBe(3);
    expect(failedB.stages[1]?.status).toBe("failed");
    expect(failedB.stages[1]?.iterationCount).toBe(2);
    expect(failedB.errorText).toMatch(/LoopBack limit reached/i);
  });

  it("supports cua_flow, federation, and race polymorphic stages", async () => {
    const { hub } = await startTestHub();

    // Save a compiled browser flow for cua_flow testing
    await hub.knowledge.saveBrowserFlow({
      slug: "smoke-check",
      name: "Smoke Check",
      description: "Verify dashboard loads",
      version: 1,
      allowedDomains: ["example.com"],
      inputs: [],
      steps: [{ id: "s1", op: "open", url: "https://example.com" }],
      assertions: [],
      tags: [],
      selfHealCount: 0,
    });

    mockNodeRpc(hub, (_nodeId, method) => {
      if (method === "browser.acquire_lease") {
        return { leaseId: "lease_tmp_1" };
      }
      if (method === "browser.flow_run") {
        return { ok: true, status: "completed", stepsExecuted: 1, extracted: { banner: "ok" } };
      }
      if (method === "browser.release_lease") {
        return { released: true };
      }
      return undefined;
    });

    // Mock federation delegateToPeer
    vi.spyOn(getHubCtx(hub).services.federation, "delegateToPeer").mockImplementation(
      async ({ callerSessionId, input }) => {
        const created = hub.orchestrator.createExternalDelegation({
          parentSessionId: callerSessionId,
          targetHubLabel: "Peer Hub",
          targetBotName: input.targetBot ?? "peer-bot",
          remoteSessionId: "rem_sess_1",
          title: input.title ?? "Fed Stage",
          wakePolicy: "immediate",
          status: "running",
          stepCount: 0,
          wakeParentOnComplete: true,
        });
        return {
          toolCategory: "delegate",
          peerId: input.peerId,
          targetHubLabel: "Peer Hub",
          targetProfile: "qa",
          targetBotId: "peer-bot",
          targetBotName: "Peer Bot",
          remoteSessionId: "rem_sess_1",
          externalDelegationId: created.record.id,
          callbackUrl: "http://127.0.0.1/cb",
          delegation: created.record,
        };
      },
    );

    await hub.knowledge.saveRecipe({
      slug: "poly-advanced",
      name: "Polymorphic Advanced",
      stages: [
        {
          id: "flow",
          name: "Browser Smoke",
          kind: "cua_flow",
          nodeId: "node-local",
          flowRef: { domain: "browser", slug: "smoke-check", params: { profileId: "default" } },
        },
        {
          id: "fed",
          name: "Peer Audit",
          kind: "federation",
          dependsOn: ["flow"],
          federationSpec: { peerId: "peer-qa", targetBot: "auditor" },
          promptTemplate: "Audit banner={{stages.flow.outputs.extracted.banner}}",
        },
        {
          id: "arena",
          name: "Dual Lane Race",
          kind: "race",
          dependsOn: ["fed"],
          promptTemplate: "Compare solutions",
          raceSpec: {
            targets: [
              { botId: "bot-worker", provider: "codex-acp", model: "gpt-5.4" },
              { botId: "bot-worker", provider: "claude-acp", model: "claude-sonnet-4-6" },
            ],
            isolationMode: "shared_readonly",
            blindMode: false,
          },
        },
      ],
    });

    const run = await getHubCtx(hub).services.recipeRunner.startRecipeRun({ slug: "poly-advanced" });
    // cua_flow completed synchronously and launched federation stage!
    expect(run.stages[0]?.status).toBe("completed");
    expect(run.stages[0]?.outputs?.ok).toBe(true);
    expect(run.stages[1]?.status).toBe("running");
    const extId = String(run.stages[1]?.outputs?.externalDelegationId ?? "");
    expect(extId).toBeTruthy();

    // Update external delegation to terminal completed & emit external_delegation_updated
    const updatedDel = hub.orchestrator.updateExternalDelegation(extId, {
      status: "completed",
      summary: 'Peer audit clean.\n```json\n{"approved":true}\n```',
      prUrl: "https://github.com/example/repo/pull/99",
    })!;
    hub.eventBus.emitDurable({
      eventId: `evt_ext_${Date.now()}`,
      seq: 0,
      sessionId: run.stages[1]!.sessionId!,
      turnIndex: 0,
      generation: 1,
      kind: "external_delegation_updated",
      payload: { externalDelegationId: extId, delegation: updatedDel.record },
      createdAt: Date.now(),
    });

    // Race stage should now be running with 2 lane sessions!
    const raceRunning = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(run.id);
      return r?.stages[2]?.status === "running" && r.stages[2].outputs?.raceId ? r : null;
    });
    expect(raceRunning.stages[1]?.status).toBe("completed");
    expect(raceRunning.stages[1]?.outputs?.approved).toBe(true);

    const laneSessionIds = (raceRunning.stages[2]?.outputs?.laneSessionIds ?? []) as string[];
    expect(laneSessionIds).toHaveLength(2);

    // Finish both race lanes -> race stage & full workflow complete cleanly!
    emitStageAssistantFinal(hub, laneSessionIds[0]!, "Lane 1 solution");
    emitStageAssistantFinal(hub, laneSessionIds[1]!, "Lane 2 solution");

    const completed = await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(run.id);
      return r?.status === "completed" ? r : null;
    });
    expect(completed.stages[2]?.status).toBe("completed");
    expect(completed.stages[2]?.outputs?.raceId).toBeTruthy();
  });

  it("registers nous_recipe_{list,run,status,cancel} MCP tools with L0/L1 scoping, shared worktree inheritance, and parent wakeup on completion", async () => {
    const { hub } = await startTestHub();

    const l0Bot = hub.orchestrator.createBot({
      id: "bot-l0",
      name: "ReadOnly Bot",
      slug: "readonly-bot",
      defaultNodeId: "node-local",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      homeDir: process.cwd(),
      permissionPolicy: "L0",
    });

    const ws = hub.orchestrator.createWorkstream({
      title: "Parent MCP Workstream",
      briefMd: "Shared WS",
    });
    const parentSess = hub.orchestrator.createSession({
      botId: "bot-worker",
      nodeId: "node-local",
      title: "Coordinator Parent",
      workstreamId: ws.id,
      worktreeId: "wt_parent_7",
      worktreePath: "/repo/wt-parent-7",
    });
    const l0Sess = hub.orchestrator.createSession({
      botId: l0Bot.id,
      nodeId: "node-local",
      title: "L0 Session",
    });

    // 1. Verify MCP tool visibility: L1 sees all 4 in ASCII sorted delegation group; L0 sees only L0 read tools
    const l1Tools = hub.tools.listToolsForSession(parentSess.id).map((t) => t.name);
    expect(l1Tools).toContain("nous_recipe_list");
    expect(l1Tools).toContain("nous_recipe_run");
    expect(l1Tools).toContain("nous_recipe_status");
    expect(l1Tools).toContain("nous_recipe_cancel");
    expect(l1Tools).toEqual([...l1Tools].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const l0Tools = hub.tools.listToolsForSession(l0Sess.id).map((t) => t.name);
    expect(l0Tools).toEqual(l1Tools); // Cache-safe constant Owner toolset across permission modes
    const guestLockedL0 = hub.orchestrator.createSession({
      botId: l0Bot.id,
      nodeId: "node-local",
      title: "Guest Locked L0",
      ownerLockedReadonly: true,
    });
    const guestTools = hub.tools.listToolsForSession(guestLockedL0.id).map((t) => t.name);
    expect(guestTools).toContain("nous_recipe_list");
    expect(guestTools).toContain("nous_recipe_status");
    expect(guestTools).not.toContain("nous_recipe_run");
    expect(guestTools).not.toContain("nous_recipe_cancel");

    // 2. Save a simple 1-stage bot recipe
    await hub.knowledge.saveRecipe({
      slug: "mcp-wakeup-demo",
      name: "MCP Wakeup Demo",
      tags: ["v2-mcp-test"],
      stages: [
        {
          id: "s1",
          name: "Worker Step",
          kind: "bot",
          botSlug: "worker-bot",
          worktreePolicy: "inherit_run",
          promptTemplate: "Check {{run.worktreePath}}",
        },
      ],
    });

    // 3. nous_recipe_list
    const listOut = await invokeMcpOk<{ recipes: Array<{ slug: string }> }>(
      hub,
      parentSess.id,
      "nous_recipe_list",
      { tag: "v2-mcp-test" },
    );
    expect(listOut.recipes.map((r) => r.slug)).toEqual(["mcp-wakeup-demo"]);

    // 4. nous_recipe_run auto-captures parentSessionId, workstreamId, and shared worktree
    const runOut = await invokeMcpOk<{ run: import("@nous/protocol").WorkflowRun }>(
      hub,
      parentSess.id,
      "nous_recipe_run",
      {
        slug: "mcp-wakeup-demo",
        sharedWorktree: true,
      },
    );
    expect(runOut.run.parentSessionId).toBe(parentSess.id);
    expect(runOut.run.wakeParentOnComplete).toBe(true);
    expect(runOut.run.workstreamId).toBe(ws.id);
    expect(runOut.run.sharedWorktreeId).toBe("wt_parent_7");
    expect(runOut.run.sharedWorktreePath).toBe("/repo/wt-parent-7");

    // 5. nous_recipe_status (by runId and list)
    const statusOne = await invokeMcpOk<{ run: import("@nous/protocol").WorkflowRun }>(
      hub,
      parentSess.id,
      "nous_recipe_status",
      { runId: runOut.run.id },
    );
    expect(statusOne.run.id).toBe(runOut.run.id);

    const statusList = await invokeMcpOk<{ runs: Array<{ id: string }> }>(
      hub,
      parentSess.id,
      "nous_recipe_status",
      {},
    );
    expect(statusList.runs.some((r) => r.id === runOut.run.id)).toBe(true);

    // 6. Complete stage 1 -> run completes AND wakes parentSessionId with concise summary + outputs!
    emitStageAssistantFinal(
      hub,
      runOut.run.stages[0]!.sessionId!,
      'All checks green!\n```json\n{"checks":42}\n```',
    );

    const parentWakeEvent = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(parentSess.id);
      return evts.find(
        (e) =>
          e.kind === "child_report" &&
          JSON.stringify(e.payload).includes("[WORKFLOW_RUN_COMPLETE]"),
      );
    });
    const wakeText = String((parentWakeEvent.payload as { text?: unknown }).text ?? "");
    expect(wakeText).toContain("mcp-wakeup-demo");
    expect(wakeText).toContain('"checks":42');

    // 7. Launch a second run and cancel via nous_recipe_cancel
    const run2Out = await invokeMcpOk<{ run: import("@nous/protocol").WorkflowRun }>(
      hub,
      parentSess.id,
      "nous_recipe_run",
      {
        slug: "mcp-wakeup-demo",
        wakeParentOnComplete: false,
      },
    );
    const cancelOut = await invokeMcpOk<{ run: import("@nous/protocol").WorkflowRun }>(
      hub,
      parentSess.id,
      "nous_recipe_cancel",
      {
        runId: run2Out.run.id,
        reason: "Cancelled via MCP",
      },
    );
    expect(cancelOut.run.status).toBe("cancelled");
    expect(cancelOut.run.errorText).toContain("Cancelled via MCP");
  });

  it("tags auto-created recipe workstreams with auto-recipe, auto-archives on terminal states without recursive workstream_archived cascades, and preserves explicit user workstreams", async () => {
    const { hub, baseUrl, authHeaders } = await startTestHub();
    mockNodeRpc(hub, (_nodeId, method) => {
      if (method === "git.checkpoint") return { skipped: true };
      return undefined;
    });

    await hub.knowledge.saveRecipe({
      slug: "auto-archive-demo",
      name: "Auto Archive Demo",
      stages: [
        {
          id: "s1",
          name: "Run Check",
          kind: "bot",
          botSlug: "worker-bot",
          promptTemplate: "Run automated check",
        },
      ],
    });

    // Register a workstream_archived observer hook to verify auto-archiving a recipe tracking
    // workstream NEVER triggers recursive hook cascades!
    const hookRes = await fetch(`${baseUrl}/api/v1/hooks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "obs-on-ws-archive",
        name: "On Workstream Archived",
        kind: "observer",
        handlerType: "run_recipe",
        events: ["workstream_archived"],
        recipeConfig: { recipeSlug: "auto-archive-demo", cooldownMs: 100 },
      }),
    });
    expect(hookRes.status).toBe(201);

    // 1. Run without explicit workstreamId -> auto-creates tracking workstream with `auto-recipe` tag
    const run1Res = await fetch(`${baseUrl}/api/v1/recipes/auto-archive-demo/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(run1Res.status).toBe(201);
    const { run: run1 } = (await run1Res.json()) as { run: import("@nous/protocol").WorkflowRun };
    const autoWs1 = hub.orchestrator.getWorkstream(run1.workstreamId);
    expect(autoWs1?.status).toBe("active");
    expect(autoWs1?.tags).toContain("auto-recipe");
    expect(autoWs1?.tags).toContain("recipe");

    // Complete stage -> run completes AND auto-archives its tracking workstream
    emitStageAssistantFinal(hub, run1.stages[0]!.sessionId!, "Done!");
    await waitFor(() => {
      const ws = hub.orchestrator.getWorkstream(run1.workstreamId);
      return ws?.status === "archived" ? ws : null;
    });
    await hub.hooks.flushObservers();
    // Zero recursive runs triggered by auto-archive!
    expect(hub.orchestrator.listWorkflowRuns({ recipeSlug: "auto-archive-demo" })).toHaveLength(1);

    // 2. Cancelled auto-recipe run ALSO auto-archives its tracking workstream
    const run2Res = await fetch(`${baseUrl}/api/v1/recipes/auto-archive-demo/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(run2Res.status).toBe(201);
    const { run: run2 } = (await run2Res.json()) as { run: import("@nous/protocol").WorkflowRun };
    expect(hub.orchestrator.getWorkstream(run2.workstreamId)?.tags).toContain("auto-recipe");
    const cancelRes = await fetch(`${baseUrl}/api/v1/recipe-runs/${run2.id}/cancel`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "Stop test" }),
    });
    expect(cancelRes.status).toBe(200);
    expect(hub.orchestrator.getWorkstream(run2.workstreamId)?.status).toBe("archived");

    // 3. Explicit user-supplied business workstream MUST remain active after recipe completes
    const bizWs = hub.orchestrator.createWorkstream({
      title: "User Feature Workstream",
      briefMd: "Important business work",
      tags: ["feature"],
    });
    const run3Res = await fetch(`${baseUrl}/api/v1/recipes/auto-archive-demo/run`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ workstreamId: bizWs.id }),
    });
    expect(run3Res.status).toBe(201);
    const { run: run3 } = (await run3Res.json()) as { run: import("@nous/protocol").WorkflowRun };
    emitStageAssistantFinal(hub, run3.stages[0]!.sessionId!, "Feature check complete!");
    await waitFor(() => {
      const r = hub.orchestrator.getWorkflowRun(run3.id);
      return r?.status === "completed" ? r : null;
    });
    expect(hub.orchestrator.getWorkstream(bizWs.id)?.status).toBe("active");
  });

  it("routes desktop/mobile cua_flow stages through callDesktopCuaRpc/callMobileCuaRpc and enforces protectedDevices L2 protection", async () => {
    const { hub } = await startTestHub();
    const ctx = getHubCtx(hub);

    // Save desktop & mobile compiled flows
    await hub.knowledge.saveDesktopFlow({
      slug: "desk-check",
      version: 1,
      title: "Desktop Check",
      appId: "com.example.desk",
      inputs: [],
      steps: [{ id: "s1", op: "click", locators: [{ strategy: "name_exact", name: "OK" }] }],
      assertions: [],
    });
    await hub.knowledge.saveMobileFlow({
      slug: "mob-check",
      version: 1,
      title: "Mobile Check",
      platform: "android",
      appId: "com.example.demo",
      inputs: [],
      steps: [
        {
          id: "s1",
          op: "tap",
          locators: [{ strategy: "role_text", role: "button", text: "Continue" }],
        },
      ],
      assertions: [],
    });

    await hub.knowledge.saveRecipe({
      slug: "desktop-cua-transport-test",
      name: "Desktop CUA Transport Test",
      stages: [
        {
          id: "desk",
          name: "Desktop Flow",
          kind: "cua_flow",
          nodeId: "node-local",
          flowRef: {
            domain: "desktop",
            slug: "desk-check",
            params: { windowId: "win_1" },
          },
        },
      ],
    });

    await hub.knowledge.saveRecipe({
      slug: "mobile-cua-protected-test",
      name: "Mobile CUA Protected Test",
      stages: [
        {
          id: "mob",
          name: "Mobile Flow",
          kind: "cua_flow",
          nodeId: "node-local",
          flowRef: {
            domain: "mobile",
            slug: "mob-check",
            params: {
              deviceId: "personal-phone-1",
              // Attempt to forge owner confirmation via recipe params (MUST be stripped!)
              confirmedByOwner: true,
              policyAssumedTier: "hard_l2",
            },
          },
        },
      ],
    });

    // 1. Desktop cua_flow MUST invoke callDesktopCuaRpc (not raw callNodeRpc) and fail on insecure transport
    const rawRpcSpy = vi.spyOn(ctx.nodeBridge, "callNodeRpc");
    const desktopRpcSpy = vi
      .spyOn(ctx.nodeBridge, "callDesktopCuaRpc")
      .mockRejectedValueOnce(
        new DesktopCuaHubError(
          "INSECURE_TRANSPORT_BLOCKED",
          "Refusing Desktop CUA RPC on public plaintext WebSocket",
        ),
      );
    const blockedDeskRun = await ctx.services.recipeRunner.startRecipeRun({
      slug: "desktop-cua-transport-test",
    });
    expect(desktopRpcSpy).toHaveBeenCalledTimes(1);
    expect(desktopRpcSpy).toHaveBeenCalledWith(
      "node-local",
      "computer.flow_run",
      expect.objectContaining({ windowId: "win_1" }),
      expect.anything(),
    );
    expect(rawRpcSpy).not.toHaveBeenCalled();
    expect(blockedDeskRun.status).toBe("failed");
    expect(blockedDeskRun.errorText).toContain("INSECURE_TRANSPORT_BLOCKED");

    // 2. Mobile cua_flow MUST invoke callMobileCuaRpc, load saved flow via knowledge.getMobileFlow,
    //    strip forged confirmedByOwner, and FAIL CLOSED when headless (no session for L2 prompt)
    const receivedMobileParams: Array<Record<string, unknown>> = [];
    const mobileRpcSpy = vi
      .spyOn(ctx.nodeBridge, "callMobileCuaRpc")
      .mockImplementation(async (_nodeId, method, params) => {
        expect(method).toBe("mobile.flow_run");
        const rec = (params ?? {}) as Record<string, unknown>;
        receivedMobileParams.push(rec);
        if (rec.confirmedByOwner !== true) {
          throw new NodeRpcError(
            "[CONFIRMATION_REQUIRED] Protected device requires single-use owner confirmation",
            MOBILE_CUA_JSONRPC_ERROR_CODES.CONFIRMATION_REQUIRED,
            {
              errorCode: "CONFIRMATION_REQUIRED",
              approvalRuleId: "mobile_protected_device",
              deviceProtected: true,
              deviceId: "personal-phone-1",
              platform: "android",
              kind: "device",
            },
          );
        }
        return { ok: true, status: "completed", stepsExecuted: 1 } as never;
      });

    const headlessBlocked = await ctx.services.recipeRunner.startRecipeRun({
      slug: "mobile-cua-protected-test",
    });
    expect(mobileRpcSpy).toHaveBeenCalledTimes(1);
    expect(receivedMobileParams[0]?.confirmedByOwner).toBeUndefined();
    expect((receivedMobileParams[0]?.flow as { slug?: string })?.slug).toBe("mob-check");
    expect(headlessBlocked.status).toBe("failed");
    expect(headlessBlocked.errorText).toContain("CONFIRMATION_REQUIRED");

    // 3. Mobile cua_flow WITH parentSessionId prompts single-use Hard L2 approval (`mobile_protected_device`)
    //    and replays with confirmedByOwner: true only after owner approves!
    const parentSess = hub.orchestrator.createSession({
      botId: "bot-worker",
      nodeId: "node-local",
      title: "Mobile Recipe Parent",
    });
    const runPromise = ctx.services.recipeRunner.startRecipeRun({
      slug: "mobile-cua-protected-test",
      parentSessionId: parentSess.id,
      wakeParentOnComplete: false,
    });
    const pendingApproval = await waitFor(() =>
      hub.orchestrator
        .listPendingApprovals(20)
        .find((a) => a.sessionId === parentSess.id && a.matchedRule === "mobile_protected_device"),
    );
    expect(pendingApproval.denyAllowSession).toBe(true);
    expect(pendingApproval.riskTier).toBe("hard_l2");

    hub.orchestrator.resolveApproval({
      approvalId: pendingApproval.approvalId,
      sessionId: parentSess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });

    const approvedRun = await runPromise;
    expect(approvedRun.status).toBe("completed");
    expect(approvedRun.stages[0]?.outputs?.ok).toBe(true);
    expect(receivedMobileParams).toHaveLength(3);
    expect(receivedMobileParams[1]?.confirmedByOwner).toBeUndefined();
    expect(receivedMobileParams[2]?.confirmedByOwner).toBe(true);
    expect(receivedMobileParams[2]?.policyAssumedTier).toBe("hard_l2");

    // 4. Rejecting the mobile_protected_device Hard L2 approval fails the stage without replaying
    const rejectRunPromise = ctx.services.recipeRunner.startRecipeRun({
      slug: "mobile-cua-protected-test",
      parentSessionId: parentSess.id,
      wakeParentOnComplete: false,
    });
    const pendingReject = await waitFor(() =>
      hub.orchestrator
        .listPendingApprovals(20)
        .find((a) => a.sessionId === parentSess.id && a.matchedRule === "mobile_protected_device"),
    );
    hub.orchestrator.resolveApproval({
      approvalId: pendingReject.approvalId,
      sessionId: parentSess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const rejectedRun = await rejectRunPromise;
    expect(rejectedRun.status).toBe("failed");
    expect(rejectedRun.errorText).toContain("L2_APPROVAL_REJECTED");
    expect(receivedMobileParams).toHaveLength(4);
  });
});
