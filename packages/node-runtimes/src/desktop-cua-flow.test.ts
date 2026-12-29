import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopCuaFlow } from "@nous/protocol";
import {
  DesktopCuaBridge,
  DesktopCuaError,
  DesktopCuaTrajectoryStore,
  compileDesktopCuaFlow,
} from "./index.js";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const MOCK_FLOW_HELPER_SOURCE = `import readline from "node:readline";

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

const APP_PRIMARY = {
  appId: "com.example.flowapp",
  pid: 5151,
  processStartTimeMs: 1700000001000,
  bundleId: "com.example.flowapp",
  executablePath: "/Applications/FlowApp.app/Contents/MacOS/FlowApp",
  codeSignValid: true,
  sensitiveCategory: "none",
};

const APP_OTHER = {
  appId: "com.example.otherapp",
  pid: 6262,
  processStartTimeMs: 1700000002000,
  bundleId: "com.example.otherapp",
  executablePath: "/Applications/OtherApp.app/Contents/MacOS/OtherApp",
  codeSignValid: true,
  sensitiveCategory: "none",
};

let snapSeq = 0;
let queryValue = "";
let submitLabel = "Submit";
let statusText = "Ready";
let windowTitle = "FlowApp Workspace";
let simulatePidDriftOnNextSnapshot = false;
let simulateErrorCodeOnNextAction = null;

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
  const replyErr = (code, errorCode, message) => {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code, message, data: { errorCode } },
      }) + "\\n",
    );
  };

  switch (req.method) {
    case "capabilities":
      reply({ available: true, provider: "macos-ax", backgroundInput: true, sessionState: "active" });
      break;
    case "apps":
      reply({
        apps: [
          { app: APP_PRIMARY, name: "FlowApp", active: true, windowCount: 1 },
          { app: APP_OTHER, name: "OtherApp", active: false, windowCount: 1 },
        ],
      });
      break;
    case "windows":
      reply({
        windows: [
          {
            windowId: "win-flow-1",
            pid: APP_PRIMARY.pid,
            processStartTimeMs: APP_PRIMARY.processStartTimeMs,
            title: windowTitle,
            app: APP_PRIMARY,
            bounds: { x: 0, y: 0, width: 1000, height: 800 },
            dpiScale: 2,
            minimized: false,
            focused: true,
            elevated: false,
          },
          {
            windowId: "win-other-2",
            pid: APP_OTHER.pid,
            processStartTimeMs: APP_OTHER.processStartTimeMs,
            title: "OtherApp Window",
            app: APP_OTHER,
            bounds: { x: 0, y: 0, width: 1000, height: 800 },
            dpiScale: 2,
            minimized: false,
            focused: false,
            elevated: false,
          },
        ],
      });
      break;
    case "snapshot": {
      snapSeq += 1;
      const appForSnap = simulatePidDriftOnNextSnapshot
        ? { ...APP_PRIMARY, pid: 9999 }
        : req.params?.windowId === "win-other-2"
          ? APP_OTHER
          : APP_PRIMARY;
      simulatePidDriftOnNextSnapshot = false;

      reply({
        snapshotId: "snap-" + snapSeq,
        windowId: req.params?.windowId ?? "win-flow-1",
        app: appForSnap,
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
        dpiScale: 2,
        tree: [
          {
            ref: "@u0",
            role: "window",
            name: windowTitle,
            children: [
              {
                ref: "@u10",
                role: "toolbar",
                name: "Main Toolbar",
                children: [
                  {
                    ref: "@u1",
                    role: "button",
                    name: "Search",
                    description: "Open search box",
                    interactive: true,
                    enabled: true,
                    bounds: { x: 20, y: 20, width: 80, height: 40 },
                  },
                  {
                    ref: "@u2",
                    role: "text_field",
                    name: "Query",
                    description: "Search input",
                    value: queryValue,
                    interactive: true,
                    enabled: true,
                    bounds: { x: 120, y: 20, width: 200, height: 40 },
                  },
                  {
                    ref: "@u3",
                    role: "button",
                    name: submitLabel,
                    description: "Execute search",
                    interactive: true,
                    enabled: true,
                    bounds: { x: 340, y: 20, width: 100, height: 40 },
                  },
                ],
              },
              {
                ref: "@u4",
                role: "static_text",
                name: "Status",
                value: statusText,
                bounds: { x: 20, y: 100, width: 300, height: 30 },
              },
              {
                ref: "@u5",
                role: "secure_text_field",
                name: "Password",
                value: "super-secret-pw",
                isPassword: true,
                interactive: true,
                enabled: true,
                bounds: { x: 20, y: 150, width: 200, height: 30 },
              },
            ],
          },
        ],
        redactedPasswordCount: 1,
        nodeCount: 7,
      });
      break;
    }
    case "screenshot": {
      reply({
        screenshotId: "shot-1",
        windowId: req.params?.windowId ?? "win-flow-1",
        app: APP_PRIMARY,
        mimeType: "image/png",
        base64: "${SAMPLE_PNG_BASE64}",
        byteSize: Buffer.from("${SAMPLE_PNG_BASE64}", "base64").length,
        imageSizePx: { width: 1000, height: 800 },
        windowBoundsLogical: { x: 0, y: 0, width: 1000, height: 800 },
        dpiScale: 2,
        redactedRegionsCount: 1,
      });
      break;
    }
    case "action": {
      if (simulateErrorCodeOnNextAction) {
        const errInfo = simulateErrorCodeOnNextAction;
        simulateErrorCodeOnNextAction = null;
        replyErr(errInfo.code, errInfo.errorCode, errInfo.message);
        break;
      }
      const action = req.params?.action;
      const text = req.params?.text;
      // Special control hooks via press_key for deterministic test state transitions
      if (action === "press_key" && Array.isArray(req.params?.keys)) {
        const k0 = req.params.keys[0];
        if (k0 === "__DRIFT_SUBMIT__") {
          submitLabel = "Run Query";
          reply({ ok: true, action, windowId: req.params?.windowId });
          break;
        }
        if (k0 === "__TRIGGER_PID_DRIFT__") {
          simulatePidDriftOnNextSnapshot = true;
          reply({ ok: true, action, windowId: req.params?.windowId });
          break;
        }
        if (k0 === "__TRIGGER_LOCKED__") {
          simulateErrorCodeOnNextAction = {
            code: -32002,
            errorCode: "DESKTOP_SESSION_LOCKED",
            message: "Screen is locked",
          };
          reply({ ok: true, action, windowId: req.params?.windowId });
          break;
        }
        if (k0 === "__TRIGGER_ELEVATION__") {
          simulateErrorCodeOnNextAction = {
            code: -32009,
            errorCode: "ELEVATION_REQUIRED",
            message: "Target window is elevated",
          };
          reply({ ok: true, action, windowId: req.params?.windowId });
          break;
        }
      }
      if (req.params?.target === "@u5") {
        replyErr(-32015, "PASSWORD_FIELD_BLOCKED", "Password field blocked");
        break;
      }
      if ((action === "type_text" || action === "set_value") && typeof text === "string") {
        queryValue = text;
        statusText = "Typed:" + text;
      }
      if (action === "click" && req.params?.target === "@u3") {
        statusText = "Submitted:" + queryValue;
        windowTitle = "FlowApp Results";
      }
      reply({
        ok: true,
        action: action ?? "click",
        windowId: req.params?.windowId ?? "win-flow-1",
        tierUsed: "a11y_semantic",
        focusChanged: action === "focus",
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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createBridgeWithMockHelper(): DesktopCuaBridge {
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-cua-flow-test-")));
  const helperPath = join(workDir, "mock-flow-helper.mjs");
  writeFileSync(helperPath, MOCK_FLOW_HELPER_SOURCE, "utf8");
  const bridge = new DesktopCuaBridge({
    helperCommand: { command: process.execPath, args: [helperPath] },
    policy: {
      enabled: true,
      mode: "allowlist_only",
      allowlistApps: [
        { appId: "com.example.flowapp", allowWrite: true },
        { appId: "com.example.otherapp", allowWrite: true },
      ],
    },
    idleEvictMs: 0,
  });
  cleanups.push(async () => {
    await bridge.dispose();
    rmSync(workDir, { recursive: true, force: true });
  });
  return bridge;
}

describe("Desktop CUA PR-2: Trajectory Compiler & 0-LLM Flow Runner", () => {
  it("records bounded secret-free trajectory, skips passwords, deduplicates focus, and compiles ranked stable locators with zero @uN refs", async () => {
    const bridge = createBridgeWithMockHelper();
    await bridge.windows();
    const snap = await bridge.snapshot({ windowId: "win-flow-1", interactiveOnly: false });

    // Consecutive focus calls + click + type_text (secret) + click
    const secretTyped = "MySuperSecretQuery_9981";
    await bridge.action({ windowId: "win-flow-1", action: "focus" });
    await bridge.action({ windowId: "win-flow-1", action: "focus" });
    await bridge.action({ windowId: "win-flow-1", action: "click", target: "@u1", snapshotId: snap.snapshotId });
    await bridge.action({
      windowId: "win-flow-1",
      action: "type_text",
      target: "@u2",
      snapshotId: snap.snapshotId,
      text: secretTyped,
    });
    // Password field action fails and is never recorded
    await expect(
      bridge.action({
        windowId: "win-flow-1",
        action: "type_text",
        target: "@u5",
        snapshotId: snap.snapshotId,
        text: "pw-12345",
      }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });
    await bridge.action({ windowId: "win-flow-1", action: "click", target: "@u3", snapshotId: snap.snapshotId });

    // Trajectory buffer never contains raw typed secret
    const rawTrajectory = bridge.getWindowTrajectory("win-flow-1");
    expect(JSON.stringify(rawTrajectory)).not.toContain(secretTyped);
    expect(JSON.stringify(rawTrajectory)).not.toContain("pw-12345");

    const compiled = await bridge.compileFlow({
      windowId: "win-flow-1",
      slug: "search-flow",
      title: "Search Flow",
    });

    // Deduplicated consecutive focus -> 4 steps total
    expect(compiled.steps).toHaveLength(4);
    expect(compiled.steps.map((s) => s.op)).toEqual(["focus", "click", "type_text", "click"]);
    expect(compiled.appId).toBe("com.example.flowapp");
    expect(compiled.inputs).toHaveLength(1);
    expect(compiled.inputs[0]?.key).toBe("query");
    expect(compiled.steps[2]?.value).toBe("{{inputs.query}}");

    // Ranked multi-candidate stable locators with ZERO @uN refs
    const serialized = JSON.stringify(compiled);
    expect(serialized).not.toContain(secretTyped);
    expect(serialized).not.toMatch(/@u\d+/);
    const clickLocators = compiled.steps[1]!.locators!;
    expect(clickLocators.map((l) => l.strategy)).toEqual([
      "role_name",
      "role_name_contains",
      "role_description",
      "path_roles",
      "window_norm_point",
    ]);
    expect(clickLocators[3]?.rolePath).toEqual(["window", "toolbar", "button"]);
  });

  it("enforces trajectory ring buffer bound of 64 entries", () => {
    const store = new DesktopCuaTrajectoryStore();
    for (let i = 0; i < 80; i++) {
      store.recordAction({ windowId: "w1", action: "press_key", keys: ["Enter"] });
    }
    expect(store.getTrajectory("w1")).toHaveLength(64);
    const flow = compileDesktopCuaFlow(
      { windowId: "w1", slug: "bounded-keys" },
      { appId: "com.example.flowapp", trajectory: store.getTrajectory("w1") },
    );
    expect(flow.steps).toHaveLength(64);
  });

  it("executes 0-LLM flow with assertions, optional skips, read_value, input scrubbing, and finalObserve", async () => {
    const bridge = createBridgeWithMockHelper();
    await bridge.windows();

    const secretInput = "SensitiveCustomerQuery_7741";
    const flow: DesktopCuaFlow = {
      slug: "full-flow",
      version: 1,
      title: "Full Flow",
      appId: "com.example.flowapp",
      platform: "any",
      inputs: [{ key: "query", type: "string", required: true }],
      steps: [
        { id: "s1", op: "focus", optional: false },
        {
          id: "s2_optional_miss",
          op: "click",
          locators: [{ strategy: "role_name", role: "button", name: "NonExistentBanner" }],
          optional: true,
          timeoutMs: 120,
        },
        {
          id: "s3_type",
          op: "type_text",
          locators: [{ strategy: "role_name", role: "text_field", name: "Query" }],
          value: "{{inputs.query}}",
          optional: false,
        },
        {
          id: "s4_submit",
          op: "click",
          locators: [{ strategy: "role_name", role: "button", name: "Submit" }],
          optional: false,
        },
        {
          id: "s5_read",
          op: "read_value",
          locators: [{ strategy: "role_name", role: "static_text", name: "Status" }],
          saveAs: "statusVal",
          optional: false,
        },
      ],
      assertions: [
        { kind: "window_title_contains", expected: "Results" },
        { kind: "element_visible", locators: [{ strategy: "role_name", role: "button", name: "Submit" }] },
        { kind: "element_hidden", locators: [{ strategy: "role_name", role: "button", name: "GhostButton" }] },
        { kind: "element_value_contains", locators: [{ strategy: "role_name", role: "static_text", name: "Status" }], expected: "Submitted:" },
        { kind: "output_non_empty", outputKey: "statusVal" },
      ],
    };

    const result = await bridge.runFlow({
      windowId: "win-flow-1",
      flow,
      inputs: { query: secretInput },
      finalObserve: "screenshot",
      screenshotFormat: "png",
    });

    expect(result.status).toBe("completed");
    expect(result.stepsExecuted).toBe(4); // optional step skipped cleanly
    expect(result.assertionsPassed).toBe(5);
    expect(result.totalAssertions).toBe(5);
    // Input secret MUST be scrubbed from outputs!
    expect(String(result.outputs.statusVal)).toContain("Submitted:");
    expect(String(result.outputs.statusVal)).not.toContain(secretInput);
    expect(String(result.outputs.statusVal)).toContain("[REDACTED_INPUT]");
    expect(result.finalScreenshot?.mimeType).toBe("image/png");
  });

  it("rejects cross-app execution, password reads/writes, pinned PID drift, and hard security errors without downgrading to needs_heal", async () => {
    const bridge = createBridgeWithMockHelper();
    await bridge.windows();

    const baseFlow: DesktopCuaFlow = {
      slug: "pinned-flow",
      version: 1,
      title: "Pinned Flow",
      appId: "com.example.flowapp",
      platform: "any",
      inputs: [],
      steps: [{ id: "s1", op: "focus", optional: false }],
      assertions: [],
    };

    // 1. Cross-app mismatch fails closed with APP_NOT_ALLOWLISTED
    await expect(
      bridge.runFlow({ windowId: "win-other-2", flow: baseFlow }),
    ).rejects.toMatchObject({ code: "APP_NOT_ALLOWLISTED" });

    // 2. Password field blocked on read_value (hard fail, NOT needs_heal)
    const readPwFlow: DesktopCuaFlow = {
      ...baseFlow,
      steps: [
        {
          id: "s_pw",
          op: "read_value",
          locators: [{ strategy: "role_name", role: "secure_text_field", name: "Password" }],
          saveAs: "pw",
          optional: false,
        },
      ],
    };
    await expect(
      bridge.runFlow({ windowId: "win-flow-1", flow: readPwFlow }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });

    // 3. Password field blocked on type_text (hard fail, NOT needs_heal)
    const typePwFlow: DesktopCuaFlow = {
      ...baseFlow,
      steps: [
        {
          id: "s_pw_type",
          op: "type_text",
          locators: [{ strategy: "role_name", role: "secure_text_field", name: "Password" }],
          value: "abc",
          optional: false,
        },
      ],
    };
    await expect(
      bridge.runFlow({ windowId: "win-flow-1", flow: typePwFlow }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });

    // 4. Hard security/lifecycle errors (DESKTOP_SESSION_LOCKED, ELEVATION_REQUIRED) never downgrade to needs_heal
    await bridge.action({ windowId: "win-flow-1", action: "press_key", keys: ["__TRIGGER_LOCKED__"] });
    await expect(
      bridge.runFlow({
        windowId: "win-flow-1",
        flow: {
          ...baseFlow,
          steps: [
            {
              id: "s_click",
              op: "click",
              locators: [{ strategy: "role_name", role: "button", name: "Search" }],
              optional: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "DESKTOP_SESSION_LOCKED" });

    await bridge.action({ windowId: "win-flow-1", action: "press_key", keys: ["__TRIGGER_ELEVATION__"] });
    await expect(
      bridge.runFlow({
        windowId: "win-flow-1",
        flow: {
          ...baseFlow,
          steps: [
            {
              id: "s_click",
              op: "click",
              locators: [{ strategy: "role_name", role: "button", name: "Search" }],
              optional: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "ELEVATION_REQUIRED" });

    // 5. Pinned process PID drift mid-flow aborts with WINDOW_NOT_FOUND (never needs_heal)
    await bridge.action({ windowId: "win-flow-1", action: "press_key", keys: ["__TRIGGER_PID_DRIFT__"] });
    await expect(
      bridge.runFlow({
        windowId: "win-flow-1",
        flow: {
          ...baseFlow,
          steps: [
            {
              id: "s_click",
              op: "click",
              locators: [{ strategy: "role_name", role: "button", name: "Search" }],
              optional: false,
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(DesktopCuaError);
  });

  it("returns structured single-point needs_heal with redacted recoverySnapshot on UI drift and resumes via startStepIndex", async () => {
    const bridge = createBridgeWithMockHelper();
    await bridge.windows();
    // Trigger UI label drift: "Submit" -> "Run Query"
    await bridge.action({ windowId: "win-flow-1", action: "press_key", keys: ["__DRIFT_SUBMIT__"] });

    const driftedFlow: DesktopCuaFlow = {
      slug: "drift-flow",
      version: 1,
      title: "Drift Flow",
      appId: "com.example.flowapp",
      platform: "any",
      inputs: [{ key: "query", type: "string", required: true }],
      steps: [
        {
          id: "step_type",
          op: "type_text",
          locators: [{ strategy: "role_name", role: "text_field", name: "Query" }],
          value: "{{inputs.query}}",
          optional: false,
        },
        {
          id: "step_submit",
          op: "click",
          locators: [{ strategy: "role_name", role: "button", name: "Submit" }],
          optional: false,
          timeoutMs: 200,
        },
      ],
      assertions: [{ kind: "window_title_contains", expected: "Results" }],
    };

    const driftedRes = await bridge.runFlow({
      windowId: "win-flow-1",
      flow: driftedFlow,
      inputs: { query: "heal-test-query" },
      finalObserve: "none",
    });

    expect(driftedRes.status).toBe("needs_heal");
    expect(driftedRes.stepsExecuted).toBe(1);
    expect(driftedRes.healContext?.failedStepIndex).toBe(1);
    expect(driftedRes.healContext?.failedStepId).toBe("step_submit");
    expect(driftedRes.healContext?.op).toBe("click");
    expect(driftedRes.healContext?.triedLocators).toEqual(['role_name(button:"Submit")']);
    expect(driftedRes.healContext?.recoverySnapshot?.redactedPasswordCount).toBe(1);
    expect(JSON.stringify(driftedRes.healContext?.recoverySnapshot)).not.toContain("super-secret-pw");

    // Patch ONLY step_submit and resume from startStepIndex=1
    const healedFlow: DesktopCuaFlow = {
      ...driftedFlow,
      version: 2,
      steps: driftedFlow.steps.map((s) =>
        s.id === "step_submit"
          ? { ...s, locators: [{ strategy: "role_name", role: "button", name: "Run Query" }] }
          : s,
      ),
    };
    const resumed = await bridge.runFlow({
      windowId: "win-flow-1",
      flow: healedFlow,
      startStepIndex: 1,
      inputs: { query: "heal-test-query" },
      finalObserve: "none",
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.stepsExecuted).toBe(1);
    expect(resumed.assertionsPassed).toBe(1);
  });
});
