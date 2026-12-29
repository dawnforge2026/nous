#!/usr/bin/env node
/**
 * Offline deterministic benchmark for Desktop CUA Efficiency PR-1 & PR-2:
 *   1. Legacy atomic MCP calls (uncached preflight: 10 steps = 20 Hub<->Node RPCs)
 *   2. Atomic MCP calls with Hub allow_l1 preflight cache (10 steps = 11 Hub<->Node RPCs)
 *   3. PR-1 Code-Mode `nous_computer_script` (10 steps = 1 Hub<->Node RPC + 1 LLM turn,
 *      returning `delta_snapshot` + `stateSummary`)
 *   4. PR-2 Compiled 0-LLM Desktop Flow `nous_computer_flow` (10 steps = 0 LLM turns,
 *      1 Hub<->Node RPC, 0 Worker spawns, post-condition assertions verified)
 *   5. PR-2 Drift -> Single-Point Self-Heal -> Replay Remaining (`needs_heal` -> `heal(v1->v2)` -> `completed`)
 *
 * Uses a real loopback HubServer + NodeAgent + persistent NDJSON mock Desktop CUA helper.
 * Cleans up all temporary directories on exit.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { HubServer } from "../apps/hub/dist/index.js";
import { NodeAgent } from "../apps/node-agent/dist/index.js";

const MOCK_HELPER_SOURCE = `import readline from "node:readline";

if (process.argv.includes("--probe")) {
  process.stdout.write(
    JSON.stringify({
      available: true,
      provider: "macos-ax",
      backgroundInput: true,
      sessionState: "active",
    }) + "\\n",
  );
  process.exit(0);
}

const APP = {
  appId: "com.example.benchapp",
  pid: 4242,
  processStartTimeMs: 1700000000000,
  bundleId: "com.example.benchapp",
  executablePath: "/Applications/BenchApp.app/Contents/MacOS/BenchApp",
  codeSignValid: true,
  sensitiveCategory: "none",
};

const WINDOW = {
  windowId: "win-bench-1",
  pid: 4242,
  processStartTimeMs: 1700000000000,
  title: "BenchApp Workspace",
  app: APP,
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  dpiScale: 2,
  minimized: false,
  focused: true,
  elevated: false,
};

let snapSeq = 0;
let helperCalls = 0;
let submitLabel = "Submit";
let queryValue = "";
let statusValue = "Idle";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const reply = (result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  };
  helperCalls += 1;
  switch (req.method) {
    case "capabilities":
      reply({ available: true, provider: "macos-ax", backgroundInput: true, sessionState: "active" });
      break;
    case "apps":
      reply({ apps: [{ app: APP, name: "BenchApp", active: true, windowCount: 1 }] });
      break;
    case "windows":
      reply({ windows: [WINDOW] });
      break;
    case "snapshot": {
      snapSeq += 1;
      const snapshotId = "snap-bench-" + snapSeq;
      const isDelta = Boolean(req.params && req.params.delta && req.params.baseSnapshotId);
      reply({
        snapshotId,
        windowId: WINDOW.windowId,
        app: APP,
        bounds: WINDOW.bounds,
        dpiScale: WINDOW.dpiScale,
        tree: [
          {
            ref: "@u1",
            role: "button",
            name: "Search",
            interactive: true,
            enabled: true,
            bounds: { x: 10, y: 10, width: 100, height: 32 },
          },
          {
            ref: "@u2",
            role: "text_field",
            name: "Query",
            value: queryValue,
            interactive: true,
            enabled: true,
            bounds: { x: 120, y: 10, width: 240, height: 32 },
          },
          {
            ref: "@u3",
            role: "button",
            name: submitLabel,
            interactive: true,
            enabled: true,
            bounds: { x: 370, y: 10, width: 90, height: 32 },
          },
          {
            ref: "@u4",
            role: "static_text",
            name: "Status",
            value: statusValue,
            interactive: false,
            enabled: true,
            bounds: { x: 10, y: 60, width: 300, height: 24 },
          },
        ],
        ...(isDelta
          ? {
              diff: {
                baseSnapshotId: req.params.baseSnapshotId,
                added: [],
                removedRefs: [],
                changed: [{ ref: "@u2", fields: { value: queryValue || "bench-query" } }],
              },
            }
          : {}),
        redactedPasswordCount: 0,
        nodeCount: 4,
      });
      break;
    }
    case "action": {
      const act = req.params?.action;
      if (act === "press_key" && Array.isArray(req.params?.keys) && req.params.keys[0] === "__BENCH_DRIFT__") {
        submitLabel = "Run Search";
      }
      if ((act === "type_text" || act === "set_value") && typeof req.params?.text === "string") {
        queryValue = req.params.text;
      }
      if (act === "click" && req.params?.target === "@u3") {
        statusValue = "Done:" + queryValue;
      }
      reply({
        ok: true,
        action: act ?? "click",
        windowId: req.params?.windowId ?? WINDOW.windowId,
        tierUsed: "a11y_semantic",
        focusChanged: false,
      });
      break;
    }
    case "shutdown":
      reply({ ok: true });
      process.exit(0);
      break;
    default:
      reply({ ok: true });
  }
});
`;

async function callMcpTool(hub, baseUrl, sessionId, toolName, args) {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const body = await res.json();
  if (!res.ok || body.error || body.result?.isError) {
    throw new Error(
      `MCP call ${toolName} failed: ${JSON.stringify(body.error ?? body.result ?? body)}`,
    );
  }
  const text = body.result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text);
}

async function runAtomic10StepWorkflow(hub, baseUrl, sessionId, opts) {
  const steps = [
    ["nous_computer_click", { windowId: "win-bench-1", target: "@u1" }],
    ["nous_computer_type_text", { windowId: "win-bench-1", target: "@u2", text: "bench-query" }],
    ["nous_computer_press_key", { windowId: "win-bench-1", keys: ["Tab"] }],
    ["nous_computer_click", { windowId: "win-bench-1", target: "@u3" }],
    ["nous_computer_type_text", { windowId: "win-bench-1", target: "@u2", text: "bench-query-2", mode: "set_value" }],
    ["nous_computer_scroll", { windowId: "win-bench-1", direction: "down", amount: 240 }],
    ["nous_computer_focus", { windowId: "win-bench-1" }],
    ["nous_computer_click", { windowId: "win-bench-1", target: "@u1" }],
    ["nous_computer_press_key", { windowId: "win-bench-1", keys: ["Enter"] }],
    ["nous_computer_click", { windowId: "win-bench-1", target: "@u3" }],
  ];
  for (const [toolName, args] of steps) {
    if (opts.clearPreflightBeforeEach) {
      hub.desktopCuaPreflightCache.clear();
    }
    await callMcpTool(hub, baseUrl, sessionId, toolName, args);
  }
}

const CODE_MODE_10_STEP_SCRIPT = `
await win.click({ target: "@u1" });
await win.typeText({ target: "@u2", text: "bench-query" });
await win.pressKey({ keys: ["Tab"] });
await win.click({ target: "@u3" });
await win.setValue({ target: "@u2", text: "bench-query-2" });
await win.scroll({ direction: "down", amount: 240 });
await win.focus();
await win.click({ target: "@u1" });
await win.pressKey({ keys: ["Enter"] });
await win.click({ target: "@u3" });
return { completed: 10 };
`.trim();

const COMPILED_10_STEP_FLOW = {
  slug: "bench-10step",
  version: 1,
  title: "Bench 10-Step Compiled Desktop Flow",
  appId: "com.example.benchapp",
  platform: "any",
  inputs: [
    { key: "query1", type: "string", required: true },
    { key: "query2", type: "string", required: true },
  ],
  steps: [
    { id: "s1", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Search" }] },
    { id: "s2", op: "type_text", locators: [{ strategy: "role_name", role: "text_field", name: "Query" }], value: "{{inputs.query1}}" },
    { id: "s3", op: "press_key", keys: ["Tab"] },
    { id: "s4", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Submit" }], timeoutMs: 200 },
    { id: "s5", op: "set_value", locators: [{ strategy: "role_name", role: "text_field", name: "Query" }], value: "{{inputs.query2}}" },
    { id: "s6", op: "scroll", direction: "down", amount: 240 },
    { id: "s7", op: "focus" },
    { id: "s8", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Search" }] },
    { id: "s9", op: "press_key", keys: ["Enter"] },
    { id: "s10", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Submit" }], timeoutMs: 200 },
  ],
  assertions: [
    { kind: "window_title_contains", expected: "BenchApp" },
    { kind: "element_value_contains", locators: [{ strategy: "role_name", role: "static_text", name: "Status" }], expected: "Done:" },
  ],
};

async function main() {
  const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "nous-bench-cua-")));
  const helperPath = join(workRoot, "mock-cua-helper.mjs");
  let hub = null;
  let nodeAgent = null;

  try {
    writeFileSync(helperPath, MOCK_HELPER_SOURCE, "utf8");

    hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 50,
    });
    const info = await hub.start();
    const baseUrl = info.baseUrl;
    const wsUrl = info.wsNodeUrl;

    // Instrument HubServer.callNodeRpc to count real Hub<->Node RPCs
    const origCallNodeRpc = hub.callNodeRpc.bind(hub);
    let rpcCounter = 0;
    let helperMethodCounter = 0;
    hub.callNodeRpc = async (nodeId, method, params, opts) => {
      rpcCounter += 1;
      if (method !== "computer.preflight") {
        helperMethodCounter += 1;
      }
      return origCallNodeRpc(nodeId, method, params, opts);
    };

    nodeAgent = new NodeAgent({
      hubWsUrl: wsUrl,
      nodeId: "node-bench-cua",
      name: "Bench Node",
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      profileRootDir: join(workRoot, "profile"),
      desktopCuaHelperPath: helperPath,
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.example.benchapp", allowWrite: true }],
      },
    });
    await nodeAgent.start();

    const bot = hub.orchestrator.createBot({
      name: "BenchBot",
      defaultNodeId: "node-bench-cua",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-bench-cua",
      title: "Desktop CUA Bench",
    });

    // Warm up helper daemon & window cache once
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_windows", {});

    const ITERATIONS = 3;

    // 1. Legacy atomic MCP calls (uncached preflight: 10 steps = 20 Hub<->Node RPCs)
    let legacyTotalMs = 0;
    let legacyRpcPerRun = 0;
    let legacyHelperCallsPerRun = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      helperMethodCounter = 0;
      const t0 = performance.now();
      await runAtomic10StepWorkflow(hub, baseUrl, session.id, {
        clearPreflightBeforeEach: true,
      });
      legacyTotalMs += performance.now() - t0;
      legacyRpcPerRun = rpcCounter;
      legacyHelperCallsPerRun = helperMethodCounter;
    }

    // 2. Atomic MCP calls with Hub allow_l1 preflight cache (10 steps = 11 Hub<->Node RPCs)
    let cachedTotalMs = 0;
    let cachedRpcPerRun = 0;
    let cachedHelperCallsPerRun = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      hub.desktopCuaPreflightCache.clear();
      rpcCounter = 0;
      helperMethodCounter = 0;
      const t0 = performance.now();
      await runAtomic10StepWorkflow(hub, baseUrl, session.id, {
        clearPreflightBeforeEach: false,
      });
      cachedTotalMs += performance.now() - t0;
      cachedRpcPerRun = rpcCounter;
      cachedHelperCallsPerRun = helperMethodCounter;
    }

    // 3. PR-1 Code-Mode nous_computer_script (10 steps = 1 Hub<->Node RPC with warm preflight + 1 LLM turn)
    hub.desktopCuaPreflightCache.clear();
    rpcCounter = 0;
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_script", {
      windowId: "win-bench-1",
      script: CODE_MODE_10_STEP_SCRIPT,
      finalObserve: "delta_snapshot",
    });
    const codeModeColdRpcs = rpcCounter;

    let codeModeTotalMs = 0;
    let codeModeRpcPerRun = 0;
    let codeModeHelperCallsPerRun = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      const t0 = performance.now();
      const res = await callMcpTool(
        hub,
        baseUrl,
        session.id,
        "nous_computer_script",
        {
          windowId: "win-bench-1",
          script: CODE_MODE_10_STEP_SCRIPT,
          finalObserve: "delta_snapshot",
        },
      );
      codeModeTotalMs += performance.now() - t0;
      codeModeRpcPerRun = rpcCounter;
      codeModeHelperCallsPerRun = res.stateSummary?.helperCalls ?? 0;
    }

    // 4. PR-2 Compiled 0-LLM Desktop Flow (0 LLM turns, 1 Hub<->Node RPC, 0 Worker spawns, assertions verified)
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "save",
      flow: COMPILED_10_STEP_FLOW,
    });

    hub.desktopCuaPreflightCache.clear();
    rpcCounter = 0;
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "run",
      slug: "bench-10step",
      windowId: "win-bench-1",
      inputs: { query1: "bench-query", query2: "bench-query-2" },
      finalObserve: "delta_snapshot",
    });
    const compiledFlowColdRpcs = rpcCounter;

    let compiledFlowTotalMs = 0;
    let compiledFlowRpcPerRun = 0;
    let compiledFlowHelperCallsPerRun = 0;
    let compiledAssertionsPassed = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      const t0 = performance.now();
      const res = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
        action: "run",
        slug: "bench-10step",
        windowId: "win-bench-1",
        inputs: { query1: "bench-query", query2: "bench-query-2" },
        finalObserve: "delta_snapshot",
      });
      if (res.status !== "completed") {
        throw new Error(`Expected compiled flow completed, got ${JSON.stringify(res)}`);
      }
      compiledFlowTotalMs += performance.now() - t0;
      compiledFlowRpcPerRun = rpcCounter;
      compiledFlowHelperCallsPerRun = res.helperCalls ?? 0;
      compiledAssertionsPassed = res.assertionsPassed ?? 0;
    }

    // 5. PR-2 Drift -> Single-Point Heal (v1 -> v2) -> Replay Remaining -> Completed PASS
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "save",
      flow: {
        slug: "bench-drift-heal",
        version: 1,
        title: "Bench Drift Heal Flow",
        appId: "com.example.benchapp",
        platform: "any",
        inputs: [{ key: "query", type: "string", required: true }],
        steps: [
          { id: "h1_search", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Search" }] },
          { id: "h2_type", op: "type_text", locators: [{ strategy: "role_name", role: "text_field", name: "Query" }], value: "{{inputs.query}}" },
          { id: "h3_submit", op: "click", locators: [{ strategy: "role_name", role: "button", name: "Submit" }], timeoutMs: 150 },
        ],
        assertions: [
          { kind: "element_value_contains", locators: [{ strategy: "role_name", role: "static_text", name: "Status" }], expected: "Done:" },
        ],
      },
    });
    // Trigger UI label drift ("Submit" -> "Run Search")
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_press_key", {
      windowId: "win-bench-1",
      keys: ["__BENCH_DRIFT__"],
    });
    rpcCounter = 0;
    const tHealStart = performance.now();
    const drifted = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "run",
      slug: "bench-drift-heal",
      windowId: "win-bench-1",
      inputs: { query: "healed-query" },
      finalObserve: "none",
    });
    if (drifted.status !== "needs_heal" || drifted.healContext?.failedStepId !== "h3_submit") {
      throw new Error(`Expected needs_heal at h3_submit, got ${JSON.stringify(drifted)}`);
    }
    const healed = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "heal",
      slug: "bench-drift-heal",
      stepId: "h3_submit",
      expectedVersion: 1,
      locators: [{ strategy: "role_name", role: "button", name: "Run Search" }],
      replayRemaining: true,
      windowId: "win-bench-1",
      inputs: { query: "healed-query" },
      finalObserve: "none",
    });
    const driftHealTotalMs = performance.now() - tHealStart;
    const driftHealRpcs = rpcCounter;
    if (healed.flow?.version !== 2 || healed.runResult?.status !== "completed") {
      throw new Error(`Expected healed v2 completed, got ${JSON.stringify(healed)}`);
    }

    const legacyAvgMs = legacyTotalMs / ITERATIONS;
    const cachedAvgMs = cachedTotalMs / ITERATIONS;
    const codeModeAvgMs = codeModeTotalMs / ITERATIONS;
    const compiledFlowAvgMs = compiledFlowTotalMs / ITERATIONS;

    const report = {
      stepsPerWorkflow: 10,
      iterations: ITERATIONS,
      modes: [
        {
          mode: "legacy_atomic_uncached_preflight",
          llmTurns: 10,
          workerSpawns: 0,
          rpcCount: legacyRpcPerRun,
          helperCalls: legacyHelperCallsPerRun,
          totalMs: Number(legacyAvgMs.toFixed(2)),
          msPerOp: Number((legacyAvgMs / 10).toFixed(2)),
          speedupFactor: 1.0,
        },
        {
          mode: "atomic_with_allow_l1_preflight_cache",
          llmTurns: 10,
          workerSpawns: 0,
          rpcCount: cachedRpcPerRun,
          helperCalls: cachedHelperCallsPerRun,
          totalMs: Number(cachedAvgMs.toFixed(2)),
          msPerOp: Number((cachedAvgMs / 10).toFixed(2)),
          speedupFactor: Number((legacyAvgMs / Math.max(0.01, cachedAvgMs)).toFixed(2)),
        },
        {
          mode: "code_mode_nous_computer_script",
          llmTurns: 1,
          workerSpawns: 1,
          rpcCount: codeModeRpcPerRun,
          coldPreflightRpcCount: codeModeColdRpcs,
          helperCalls: codeModeHelperCallsPerRun,
          totalMs: Number(codeModeAvgMs.toFixed(2)),
          msPerOp: Number((codeModeAvgMs / 10).toFixed(2)),
          rpcReductionFactor: Number((legacyRpcPerRun / Math.max(1, codeModeRpcPerRun)).toFixed(2)),
          speedupFactor: Number((legacyAvgMs / Math.max(0.01, codeModeAvgMs)).toFixed(2)),
        },
        {
          mode: "compiled_0llm_desktop_flow",
          llmTurns: 0,
          workerSpawns: 0,
          rpcCount: compiledFlowRpcPerRun,
          coldPreflightRpcCount: compiledFlowColdRpcs,
          helperCalls: compiledFlowHelperCallsPerRun,
          assertionsPassed: compiledAssertionsPassed,
          totalMs: Number(compiledFlowAvgMs.toFixed(2)),
          msPerOp: Number((compiledFlowAvgMs / 10).toFixed(2)),
          rpcReductionFactor: Number((legacyRpcPerRun / Math.max(1, compiledFlowRpcPerRun)).toFixed(2)),
          speedupFactor: Number((legacyAvgMs / Math.max(0.01, compiledFlowAvgMs)).toFixed(2)),
        },
        {
          mode: "desktop_flow_drift_heal_replay",
          llmTurns: 1,
          workerSpawns: 0,
          rpcCount: driftHealRpcs,
          driftedStepId: drifted.healContext.failedStepId,
          healedVersion: healed.flow.version,
          finalStatus: healed.runResult.status,
          assertionsPassed: healed.runResult.assertionsPassed,
          totalMs: Number(driftHealTotalMs.toFixed(2)),
        },
      ],
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (nodeAgent) {
      await nodeAgent.stop().catch(() => undefined);
    }
    if (hub) {
      await hub.stop().catch(() => undefined);
    }
    rmSync(workRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
