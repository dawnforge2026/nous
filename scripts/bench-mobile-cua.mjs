#!/usr/bin/env node
/**
 * Offline deterministic benchmark for Mobile CUA PR-1:
 *   1. Legacy atomic MCP calls (uncached preflight: 10 steps = 10 LLM turns, 20 Hub<->Node RPCs)
 *   2. Atomic MCP calls with Hub allow_l1 preflight cache (10 steps = 10 LLM turns, 11 Hub<->Node RPCs)
 *   3. PR-1 Code-Mode `nous_mobile_script` over zero-spawn loopback ADB wire protocol
 *      (10 steps = 1 LLM turn, 1 Hub<->Node RPC with warm preflight, 0 CLI spawns,
 *       returning `delta_snapshot` + `stateSummary`)
 *   4. Loopback iOS WDA HTTP hot driver (`ios_wda_http`) Code-Mode `nous_mobile_script`
 *      (10 steps = 1 LLM turn, 1 Hub<->Node RPC, 0 CLI spawns, session reused)
 *
 * Uses a real loopback HubServer + NodeAgent + real loopback TCP mock ADB server + real loopback WDA HTTP server.
 * Cleans up all servers and temporary directories cleanly on exit.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { HubServer } from "../apps/hub/dist/index.js";
import { NodeAgent } from "../apps/node-agent/dist/index.js";

function encodeAdbLenPrefixed(str) {
  const buf = Buffer.from(str, "utf8");
  return Buffer.concat([Buffer.from(buf.byteLength.toString(16).padStart(4, "0"), "ascii"), buf]);
}

function startMockAdbServer() {
  let queryVal = "";
  let statusVal = "Idle";
  let shellOps = 0;

  const buildXml = () => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="Search" resource-id="com.example.mobilebench:id/btn_search" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,100][300,200]" />
  <node index="1" text="${queryVal}" resource-id="com.example.mobilebench:id/input_query" class="android.widget.EditText" clickable="true" enabled="true" bounds="[20,220][900,320]" />
  <node index="2" text="Submit" resource-id="com.example.mobilebench:id/btn_submit" class="android.widget.Button" clickable="true" enabled="true" bounds="[20,340][300,440]" />
  <node index="3" text="${statusVal}" resource-id="com.example.mobilebench:id/txt_status" class="android.widget.TextView" clickable="false" enabled="true" bounds="[20,460][900,540]" />
</hierarchy>`;

  const server = createTcpServer((socket) => {
    let buf = Buffer.alloc(0);
    let selectedSerial = null;

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.byteLength >= 4) {
        const lenHex = buf.subarray(0, 4).toString("ascii");
        const len = Number.parseInt(lenHex, 16);
        if (!Number.isFinite(len) || buf.byteLength < 4 + len) return;
        const cmd = buf.subarray(4, 4 + len).toString("utf8");
        buf = buf.subarray(4 + len);

        if (cmd === "host:version") {
          socket.write(Buffer.concat([Buffer.from("OKAY"), encodeAdbLenPrefixed("0029")]));
          socket.end();
          return;
        }
        if (cmd === "host:devices-l") {
          const listing = "emulator-5554 device product:sdk_gphone model:Pixel_8_Bench device:emu64 transport_id:1\n";
          socket.write(Buffer.concat([Buffer.from("OKAY"), encodeAdbLenPrefixed(listing)]));
          socket.end();
          return;
        }
        if (cmd.startsWith("host:transport:")) {
          selectedSerial = cmd.slice("host:transport:".length);
          socket.write(Buffer.from("OKAY"));
          continue;
        }
        if (cmd.startsWith("shell:")) {
          const shellCmd = cmd.slice("shell:".length);
          shellOps += 1;
          socket.write(Buffer.from("OKAY"));
          if (shellCmd.includes("uiautomator dump")) {
            socket.end(Buffer.from(buildXml(), "utf8"));
          } else if (shellCmd.includes("wm size")) {
            socket.end(Buffer.from("Physical size: 1080x2400\n", "utf8"));
          } else if (shellCmd.includes("dumpsys")) {
            socket.end(
              Buffer.from("mCurrentFocus=Window{abc u0 com.example.mobilebench/com.example.MainActivity}\n", "utf8"),
            );
          } else if (shellCmd.startsWith("input text ")) {
            queryVal = shellCmd.slice("input text ".length).replace(/'/g, "").replace(/%s/g, " ");
            socket.end(Buffer.from("", "utf8"));
          } else if (shellCmd.startsWith("input tap ")) {
            statusVal = `Done:${queryVal || "tap"}`;
            socket.end(Buffer.from("", "utf8"));
          } else {
            socket.end(Buffer.from("", "utf8"));
          }
          return;
        }
        if (cmd.startsWith("exec:screencap")) {
          // 1x1 PNG binary
          const png1x1 = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
          );
          socket.write(Buffer.from("OKAY"));
          socket.end(png1x1);
          return;
        }
        socket.write(Buffer.concat([Buffer.from("FAIL"), encodeAdbLenPrefixed(`unknown:${cmd}`)]));
        socket.end();
        return;
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        getShellOps: () => shellOps,
        resetOps: () => {
          shellOps = 0;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockWdaServer() {
  let wdaOps = 0;
  let queryVal = "";
  let statusVal = "Idle";

  const buildWdaXml = () => `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication type="XCUIElementTypeApplication" name="BenchIOS" enabled="true" x="0" y="0" width="390" height="844">
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="btn_search" label="Search" enabled="true" x="20" y="100" width="120" height="44" />
    <XCUIElementTypeTextField type="XCUIElementTypeTextField" name="input_query" label="Query" value="${queryVal}" enabled="true" x="20" y="160" width="350" height="44" />
    <XCUIElementTypeButton type="XCUIElementTypeButton" name="btn_submit" label="Submit" enabled="true" x="20" y="220" width="120" height="44" />
    <XCUIElementTypeStaticText type="XCUIElementTypeStaticText" name="txt_status" label="${statusVal}" value="${statusVal}" enabled="true" x="20" y="280" width="350" height="30" />
  </XCUIElementTypeApplication>
</AppiumAUT>`;

  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const url = req.url ?? "/";
      const sendJson = (obj, code = 200) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url === "/status") {
        return sendJson({ value: { ready: true, os: { version: "18.2" }, device: "iPhone 16 Bench" }, sessionId: "wda-bench-1" });
      }
      if (url === "/session" && req.method === "POST") {
        return sendJson({ sessionId: "wda-bench-1", value: { sessionId: "wda-bench-1" } });
      }
      if (url === "/wda/activeAppInfo") {
        return sendJson({ value: { bundleId: "com.example.iosbench", name: "BenchIOS", pid: 9001 } });
      }
      if (url.endsWith("/window/size")) {
        return sendJson({ value: { width: 390, height: 844 } });
      }
      if (url === "/source" || url.endsWith("/source")) {
        wdaOps += 1;
        return sendJson({ value: buildWdaXml() });
      }
      if (url.includes("/wda/keys")) {
        wdaOps += 1;
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.value)) queryVal = parsed.value.join("");
        } catch {
          // ignore
        }
        return sendJson({ value: null });
      }
      if (url.includes("/wda/")) {
        wdaOps += 1;
        statusVal = `Done:${queryVal || "wda"}`;
        return sendJson({ value: null });
      }
      return sendJson({ value: null });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        getWdaOps: () => wdaOps,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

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
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "tap", target: "@m1" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "type_text", target: "@m2", text: "mobile-query" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "press_key", key: "tab" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "tap", target: "@m3" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "swipe", direction: "up", durationMs: 200 }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "tap", target: "@m1" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "type_text", target: "@m2", text: "mobile-query-2" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "press_key", key: "enter" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "double_tap", target: "@m3" }],
    ["nous_mobile_act", { deviceId: "emulator-5554", action: "back" }],
  ];
  for (const [toolName, args] of steps) {
    if (opts.clearPreflightBeforeEach) {
      hub.mobileCuaPreflightCache.clear();
    }
    await callMcpTool(hub, baseUrl, sessionId, toolName, args);
  }
}

const CODE_MODE_10_STEP_SCRIPT = `
await dev.tap({ target: "@m1" });
await dev.typeText({ target: "@m2", text: "mobile-query" });
await dev.pressKey({ key: "tab" });
await dev.tap({ target: "@m3" });
await dev.swipe({ direction: "up", durationMs: 200 });
await dev.tap({ target: "@m1" });
await dev.typeText({ target: "@m2", text: "mobile-query-2" });
await dev.pressKey({ key: "enter" });
await dev.doubleTap({ target: "@m3" });
await dev.back();
return { completed: 10 };
`.trim();

async function main() {
  const workRoot = realpathSync(mkdtempSync(join(tmpdir(), "nous-bench-mobile-cua-")));
  const mockAdb = await startMockAdbServer();
  const mockWda = await startMockWdaServer();
  let hub = null;
  let nodeAgent = null;

  try {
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

    const origCallNodeRpc = hub.callNodeRpc.bind(hub);
    let rpcCounter = 0;
    hub.callNodeRpc = async (nodeId, method, params, opts) => {
      rpcCounter += 1;
      return origCallNodeRpc(nodeId, method, params, opts);
    };

    nodeAgent = new NodeAgent({
      hubWsUrl: wsUrl,
      nodeId: "node-bench-mobile",
      name: "Mobile Bench Node",
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      profileRootDir: join(workRoot, "profile"),
      mobileCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        adbHost: "127.0.0.1",
        adbPort: mockAdb.port,
        allowlistDevices: [
          { deviceId: "emulator-5554", platform: "android", kind: "emulator", allowWrite: true },
          { deviceId: "ios-sim-bench-1", platform: "ios", kind: "simulator", allowWrite: true },
        ],
        hotDriverUrls: {
          "ios-sim-bench-1": mockWda.url,
        },
      },
    });
    await nodeAgent.start();

    const bot = hub.orchestrator.createBot({
      name: "MobileBenchBot",
      defaultNodeId: "node-bench-mobile",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-bench-mobile",
      title: "Mobile CUA Bench",
    });

    // Seed initial snapshots for Android emulator and iOS simulator
    await callMcpTool(hub, baseUrl, session.id, "nous_mobile_snapshot", {
      deviceId: "emulator-5554",
    });
    await callMcpTool(hub, baseUrl, session.id, "nous_mobile_snapshot", {
      deviceId: "ios-sim-bench-1",
    });

    const ITERATIONS = 3;

    // 1. Legacy atomic MCP calls (uncached preflight: 10 LLM turns, 20 Hub<->Node RPCs)
    let legacyTotalMs = 0;
    let legacyRpcPerRun = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      const t0 = performance.now();
      await runAtomic10StepWorkflow(hub, baseUrl, session.id, { clearPreflightBeforeEach: true });
      legacyTotalMs += performance.now() - t0;
      legacyRpcPerRun = rpcCounter;
    }

    // 2. Atomic MCP calls with Hub allow_l1 preflight cache (10 LLM turns, 11 Hub<->Node RPCs)
    let cachedTotalMs = 0;
    let cachedRpcPerRun = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      hub.mobileCuaPreflightCache.clear();
      rpcCounter = 0;
      const t0 = performance.now();
      await runAtomic10StepWorkflow(hub, baseUrl, session.id, { clearPreflightBeforeEach: false });
      cachedTotalMs += performance.now() - t0;
      cachedRpcPerRun = rpcCounter;
    }

    // 3. PR-1 Code-Mode nous_mobile_script over zero-spawn ADB wire (1 LLM turn, 1 RPC warm, 0 CLI spawns)
    hub.mobileCuaPreflightCache.clear();
    rpcCounter = 0;
    await callMcpTool(hub, baseUrl, session.id, "nous_mobile_script", {
      deviceId: "emulator-5554",
      script: CODE_MODE_10_STEP_SCRIPT,
      finalObserve: "delta_snapshot",
    });
    const codeModeColdRpcs = rpcCounter;

    let codeModeTotalMs = 0;
    let codeModeRpcPerRun = 0;
    let codeModeDriverCalls = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      const t0 = performance.now();
      const res = await callMcpTool(hub, baseUrl, session.id, "nous_mobile_script", {
        deviceId: "emulator-5554",
        script: CODE_MODE_10_STEP_SCRIPT,
        finalObserve: "delta_snapshot",
      });
      codeModeTotalMs += performance.now() - t0;
      codeModeRpcPerRun = rpcCounter;
      codeModeDriverCalls = res.stateSummary?.driverCalls ?? 0;
    }

    // 4. PR-1 Code-Mode nous_mobile_script over loopback iOS WDA HTTP hot driver
    hub.mobileCuaPreflightCache.clear();
    await callMcpTool(hub, baseUrl, session.id, "nous_mobile_script", {
      deviceId: "ios-sim-bench-1",
      script: CODE_MODE_10_STEP_SCRIPT,
      finalObserve: "delta_snapshot",
    });
    let wdaTotalMs = 0;
    let wdaRpcPerRun = 0;
    let wdaDriverCalls = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      rpcCounter = 0;
      const t0 = performance.now();
      const res = await callMcpTool(hub, baseUrl, session.id, "nous_mobile_script", {
        deviceId: "ios-sim-bench-1",
        script: CODE_MODE_10_STEP_SCRIPT,
        finalObserve: "delta_snapshot",
      });
      wdaTotalMs += performance.now() - t0;
      wdaRpcPerRun = rpcCounter;
      wdaDriverCalls = res.stateSummary?.driverCalls ?? 0;
    }

    const legacyAvgMs = legacyTotalMs / ITERATIONS;
    const cachedAvgMs = cachedTotalMs / ITERATIONS;
    const codeModeAvgMs = codeModeTotalMs / ITERATIONS;
    const wdaAvgMs = wdaTotalMs / ITERATIONS;

    const report = {
      stepsPerWorkflow: 10,
      iterations: ITERATIONS,
      modes: [
        {
          mode: "legacy_atomic_uncached_preflight_adb_wire",
          driver: "adb_wire",
          llmTurns: 10,
          cliSpawns: 0,
          rpcCount: legacyRpcPerRun,
          totalMs: Number(legacyAvgMs.toFixed(2)),
          msPerOp: Number((legacyAvgMs / 10).toFixed(2)),
          speedupFactor: 1.0,
        },
        {
          mode: "atomic_with_allow_l1_preflight_cache_adb_wire",
          driver: "adb_wire",
          llmTurns: 10,
          cliSpawns: 0,
          rpcCount: cachedRpcPerRun,
          totalMs: Number(cachedAvgMs.toFixed(2)),
          msPerOp: Number((cachedAvgMs / 10).toFixed(2)),
          rpcReductionFactor: Number((legacyRpcPerRun / Math.max(1, cachedRpcPerRun)).toFixed(2)),
          speedupFactor: Number((legacyAvgMs / Math.max(0.01, cachedAvgMs)).toFixed(2)),
        },
        {
          mode: "code_mode_nous_mobile_script_adb_wire",
          driver: "adb_wire",
          llmTurns: 1,
          cliSpawns: 0,
          rpcCount: codeModeRpcPerRun,
          coldPreflightRpcCount: codeModeColdRpcs,
          driverCalls: codeModeDriverCalls,
          totalMs: Number(codeModeAvgMs.toFixed(2)),
          msPerOp: Number((codeModeAvgMs / 10).toFixed(2)),
          rpcReductionFactor: Number((legacyRpcPerRun / Math.max(1, codeModeRpcPerRun)).toFixed(2)),
          llmTurnReductionFactor: 10,
          speedupFactor: Number((legacyAvgMs / Math.max(0.01, codeModeAvgMs)).toFixed(2)),
        },
        {
          mode: "code_mode_nous_mobile_script_ios_wda_http",
          driver: "ios_wda_http",
          llmTurns: 1,
          cliSpawns: 0,
          rpcCount: wdaRpcPerRun,
          driverCalls: wdaDriverCalls,
          totalMs: Number(wdaAvgMs.toFixed(2)),
          msPerOp: Number((wdaAvgMs / 10).toFixed(2)),
          rpcReductionFactor: Number((legacyRpcPerRun / Math.max(1, wdaRpcPerRun)).toFixed(2)),
          llmTurnReductionFactor: 10,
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
    await mockAdb.close();
    await mockWda.close();
    rmSync(workRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
