import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_CUA_PASSWORD_REDACTED,
  type DesktopCuaSnapshotResult,
} from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyDesktopCuaSnapshotFilter,
  DesktopCuaBridge,
  DesktopCuaError,
  runSandboxedDesktopCuaScript,
} from "./index.js";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, "base64");
const SYNTHETIC_WINDOW_SECRET = ["sk-proj", "secretTitle1234567890"].join("-");

function createInteractiveMockHelper(dir: string): string {
  const helperPath = join(dir, "mock-script-cua-helper.mjs");
  const source = `import readline from "node:readline";

const SAFE_APP = {
  appId: "com.example.editor",
  pid: 7001,
  processStartTimeMs: 1700000100000,
  bundleId: "com.example.editor",
  executablePath: "/Applications/Editor.app/Contents/MacOS/Editor",
  codeSignValid: true,
  sensitiveCategory: "none",
};

const SAFE_WINDOW = {
  windowId: "win-editor-1",
  pid: 7001,
  processStartTimeMs: 1700000100000,
  title: "Editor - Project ${SYNTHETIC_WINDOW_SECRET}",
  app: SAFE_APP,
  bounds: { x: 0, y: 0, width: 1280, height: 800 },
  dpiScale: 2,
  minimized: false,
  focused: false,
  elevated: false,
};

const OTHER_APP = {
  appId: "com.example.other",
  pid: 7002,
  processStartTimeMs: 1700000200000,
  bundleId: "com.example.other",
  executablePath: "/Applications/Other.app/Contents/MacOS/Other",
  codeSignValid: true,
  sensitiveCategory: "none",
};

const OTHER_WINDOW = {
  windowId: "win-other-2",
  pid: 7002,
  processStartTimeMs: 1700000200000,
  title: "Other App",
  app: OTHER_APP,
  bounds: { x: 100, y: 100, width: 800, height: 600 },
  dpiScale: 1,
  minimized: false,
  focused: false,
  elevated: false,
};

const MUTATING_WINDOW = {
  windowId: "win-identity-swap",
  pid: 7100,
  processStartTimeMs: 1700000300000,
  title: "Swap Target",
  app: { ...SAFE_APP, pid: 7100, processStartTimeMs: 1700000300000 },
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  dpiScale: 1,
  minimized: false,
  focused: false,
  elevated: false,
};

let snapSeq = 0;
let swapSnapshotCount = 0;
let statusAppearedAfter = 0;
let statusQueryCount = 0;
let statusGoneAfter = 0;
let statusGoneQueryCount = 0;
let inputMonitorArmed = false;
let preemptAfterChecks = 0;
let inputMonitorCheckCount = 0;
let preemptReason = "mouse_move";
const actionLog = [];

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
  const replyError = (code, message, data) => {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code, message, data } }) + "\\n",
    );
  };

  switch (req.method) {
    case "capabilities":
      reply({ available: true, provider: "macos-ax", backgroundInput: true, sessionState: "active" });
      break;
    case "apps":
      reply({
        apps: [
          { app: SAFE_APP, name: "Editor", active: true, windowCount: 1 },
          { app: OTHER_APP, name: "Other", active: false, windowCount: 1 },
        ],
      });
      break;
    case "windows":
      reply({ windows: [SAFE_WINDOW, OTHER_WINDOW, MUTATING_WINDOW] });
      break;
    case "snapshot": {
      snapSeq += 1;
      const winId = req.params?.windowId || SAFE_WINDOW.windowId;
      if (winId === "win-identity-swap") {
        swapSnapshotCount += 1;
        const app =
          swapSnapshotCount >= 2
            ? {
                ...SAFE_APP,
                appId: "com.apple.keychainaccess",
                bundleId: "com.apple.keychainaccess",
                pid: 9999,
                processStartTimeMs: 1700000999000,
              }
            : MUTATING_WINDOW.app;
        reply({
          snapshotId: "snap-swap-" + snapSeq,
          windowId: winId,
          app,
          bounds: MUTATING_WINDOW.bounds,
          dpiScale: 1,
          tree: [{ ref: "@u1", role: "AXButton", name: "Continue", interactive: true, enabled: true }],
          redactedPasswordCount: 0,
          nodeCount: 1,
        });
        break;
      }

      statusQueryCount += 1;
      statusGoneQueryCount += 1;
      const tree = [
        {
          ref: "@u0",
          role: "AXGroup",
          name: "Toolbar",
          interactive: false,
          children: [
            {
              ref: "@u1",
              role: "AXButton",
              name: "Search",
              description: "Open search box",
              interactive: true,
              enabled: true,
              bounds: { x: 10, y: 10, width: 80, height: 30 },
            },
            {
              ref: "@u2",
              role: "AXTextField",
              name: "Search Input",
              value: "",
              interactive: true,
              enabled: true,
              bounds: { x: 100, y: 10, width: 200, height: 30 },
            },
            {
              ref: "@u3",
              role: "AXSecureTextField",
              name: "Vault Password",
              value: "super-secret-pw-999",
              isPassword: true,
              interactive: true,
              enabled: true,
            },
            {
              ref: "@u4",
              role: "AXButton",
              name: "Save Document",
              description: "Save changes",
              interactive: true,
              enabled: true,
            },
            {
              ref: "@u5",
              role: "AXButton",
              name: "Save Copy",
              description: "Save a copy",
              interactive: true,
              enabled: true,
            },
          ],
        },
      ];
      if (statusAppearedAfter > 0 && statusQueryCount >= statusAppearedAfter) {
        tree.push({
          ref: "@u9",
          role: "static_text",
          name: "Ready Banner",
          value: "Done",
          interactive: false,
        });
      }
      if (statusGoneAfter > 0 && statusGoneQueryCount < statusGoneAfter) {
        tree.push({
          ref: "@u10",
          role: "static_text",
          name: "Loading Spinner",
          interactive: false,
        });
      }

      const isDelta = Boolean(req.params?.delta && req.params?.baseSnapshotId);
      reply({
        snapshotId: "snap-" + snapSeq,
        windowId: winId,
        app: winId === OTHER_WINDOW.windowId ? OTHER_APP : SAFE_APP,
        bounds: SAFE_WINDOW.bounds,
        dpiScale: 2,
        tree,
        ...(isDelta
          ? {
              diff: {
                baseSnapshotId: req.params.baseSnapshotId,
                added: [],
                removedRefs: [],
                changed: [{ ref: "@u2", fields: { value: "updated" } }],
              },
            }
          : {}),
        redactedPasswordCount: 1,
        nodeCount: tree.length + 5,
      });
      break;
    }
    case "screenshot": {
      const winId = req.params?.windowId || SAFE_WINDOW.windowId;
      const crop = req.params?.crop;
      reply({
        screenshotId: "shot-script-" + (++snapSeq),
        windowId: winId,
        app: SAFE_APP,
        mimeType: req.params?.format === "png" ? "image/png" : "image/jpeg",
        base64: "${SAMPLE_PNG_BASE64}",
        byteSize: ${SAMPLE_PNG_BYTES.byteLength},
        imageSizePx: crop ? { width: 320, height: 200 } : { width: 640, height: 400 },
        windowBoundsLogical: SAFE_WINDOW.bounds,
        ...(crop
          ? { cropBoundsLogical: { x: 100, y: 80, width: 320, height: 200 } }
          : {}),
        dpiScale: 2,
        redactedRegionsCount: 1,
      });
      break;
    }
    case "input_monitor": {
      const act = req.params?.action;
      if (act === "arm") {
        inputMonitorArmed = true;
        inputMonitorCheckCount = 0;
        reply({ supported: true, armed: true, preempted: false });
      } else if (act === "disarm") {
        inputMonitorArmed = false;
        preemptAfterChecks = 0;
        inputMonitorCheckCount = 0;
        reply({ supported: true, armed: false, preempted: false });
      } else {
        inputMonitorCheckCount += 1;
        const preempted = inputMonitorArmed && preemptAfterChecks > 0 && inputMonitorCheckCount >= preemptAfterChecks;
        reply({
          supported: true,
          armed: inputMonitorArmed,
          preempted,
          ...(preempted ? { reason: preemptReason, timestampMs: Date.now() } : {}),
        });
      }
      break;
    }
    case "action": {
      const p = req.params || {};
      actionLog.push({ action: p.action, windowId: p.windowId, target: p.target, snapshotId: p.snapshotId });
      if (p.target === "@u3" && (p.action === "type_text" || p.action === "set_value")) {
        replyError(-32015, "Refused input into password field containing " + (p.text || ""), {
          errorCode: "PASSWORD_FIELD_BLOCKED",
          target: "@u3",
        });
        break;
      }
      if (p.text === "__trigger_error_echo__") {
        replyError(-32012, "Stale target while typing __trigger_error_echo__", {
          errorCode: "STALE_ELEMENT_REF",
        });
        break;
      }
      if (p.text === "__arm_ready_banner__") {
        statusAppearedAfter = statusQueryCount + 2;
      }
      if (p.text === "__arm_spinner_gone__") {
        statusGoneAfter = statusGoneQueryCount + 2;
      }
      if (p.text === "__arm_human_preempt_mouse__") {
        preemptReason = "mouse_move";
        preemptAfterChecks = inputMonitorCheckCount + 1;
      }
      if (p.text === "__arm_human_preempt_escape__") {
        preemptReason = "escape_key";
        preemptAfterChecks = inputMonitorCheckCount + 1;
      }
      const delayMs = p.text === "__slow_action__" ? 120 : 0;
      const sendReply = () =>
        reply({
          ok: true,
          action: p.action,
          windowId: p.windowId,
          tierUsed: "a11y_semantic",
          focusChanged: p.action === "focus",
          detail: p.action + ":" + (p.windowId || "") + ":" + (p.target || "") + ":" + (p.snapshotId || "") + (p.text ? ":" + p.text : ""),
        });
      if (delayMs > 0) {
        setTimeout(sendReply, delayMs);
      } else {
        sendReply();
      }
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
  writeFileSync(helperPath, source, "utf8");
  return helperPath;
}

describe("Desktop CUA Sandboxed Code-Mode Script Runner & Bridge Integration", () => {
  const tempDirs: string[] = [];
  const activeBridges: DesktopCuaBridge[] = [];

  function makeTempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nous-cua-script-test-")));
    tempDirs.push(dir);
    return dir;
  }

  function createBridge(helperPath: string): DesktopCuaBridge {
    const bridge = new DesktopCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [
          { appId: "com.example.editor", allowWrite: true },
          { appId: "com.example.other", allowWrite: true },
        ],
      },
      helperCommand: {
        command: process.execPath,
        args: [helperPath],
      },
      idleEvictMs: 0,
    });
    activeBridges.push(bridge);
    return bridge;
  }

  afterEach(async () => {
    for (const b of activeBridges.splice(0)) {
      await b.dispose().catch(() => undefined);
    }
    for (const d of tempDirs.splice(0)) {
      if (existsSync(d)) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("blocks 12+ sandbox escape vectors, infinite loops, maxOps, and AbortSignal cancellation", async () => {
    const noopHost = {
      executeOp: async () => ({ ok: true }),
      redactText: (s: string) => s,
    };

    // 1..10: Code generation, outer-realm constructor escapes, host globals, dynamic import, WebAssembly
    const escapeVectors: Array<[string, string]> = [
      ["this.constructor.constructor", `return this.constructor.constructor("return process")();`],
      ["({}).constructor.constructor", `return ({}).constructor.constructor("return process")();`],
      ["win.click.constructor.constructor", `return win.click.constructor.constructor("return process")();`],
      ["async fn constructor", `return (async () => {}).constructor("return process")();`],
      ["eval", `return eval("1 + 1");`],
      ["new Function", `return new Function("return 1")();`],
      ["dynamic import", `await import("node:fs"); return "escaped";`],
      ["WebAssembly", `return new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));`],
    ];

    for (const [label, code] of escapeVectors) {
      await expect(
        runSandboxedDesktopCuaScript(noopHost, { script: code, timeoutMs: 3_000 }),
        `Expected escape vector "${label}" to be blocked`,
      ).rejects.toThrow();
    }

    // Check absent host globals & forbidden APIs + prototype pollution isolation
    const probeRes = await runSandboxedDesktopCuaScript(noopHost, {
      script: `
        const protoObj = {};
        protoObj.__proto__.pollutedFromSandbox = "pwned";
        return {
          hasProcess: typeof globalThis.process !== "undefined",
          hasRequire: typeof globalThis.require !== "undefined",
          hasFetch: typeof globalThis.fetch !== "undefined",
          hasSetTimeout: typeof globalThis.setTimeout !== "undefined",
          hasSetInterval: typeof globalThis.setInterval !== "undefined",
          hasLaunchApp: "launchApp" in win,
          hasMoveResize: typeof win.moveResize === "function",
          winFrozen: Object.isFrozen(win),
          "__proto__": { pollutedKey: "should-strip" },
        };
      `,
      timeoutMs: 3_000,
    });

    expect(probeRes.result).toEqual({
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasSetTimeout: false,
      hasSetInterval: false,
      hasLaunchApp: false,
      hasMoveResize: true,
      winFrozen: true,
    });
    expect(({} as Record<string, unknown>).pollutedFromSandbox).toBeUndefined();
    expect(({} as Record<string, unknown>).pollutedKey).toBeUndefined();

    // Infinite loop terminated by wall-clock timeoutMs
    const t0 = Date.now();
    await expect(
      runSandboxedDesktopCuaScript(noopHost, {
        script: `while (true) {}`,
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/DESKTOP_CUA_SCRIPT_TIMEOUT|timed out/i);
    expect(Date.now() - t0).toBeLessThan(3_000);

    // maxOps enforcement
    await expect(
      runSandboxedDesktopCuaScript(noopHost, {
        script: `
          for (let i = 0; i < 6; i++) {
            await win.focus();
          }
        `,
        maxOps: 3,
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow(/DESKTOP_CUA_SCRIPT_MAX_OPS_EXCEEDED/);

    // AbortSignal Hard-Stop cancellation mid-script
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort("user_cancel"), 80);
    await expect(
      runSandboxedDesktopCuaScript(noopHost, {
        script: `await win.sleep(5000); return "never";`,
        timeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/i);
    clearTimeout(timer);
  });

  it("applies DesktopCuaSnapshotFilter post-redaction while preserving snapshotId and redactedPasswordCount", () => {
    const baseSnapshot: DesktopCuaSnapshotResult = {
      snapshotId: "snap-filter-1",
      windowId: "win-1",
      app: { appId: "com.example.editor", pid: 10 },
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      dpiScale: 1,
      tree: [
        {
          ref: "@u0",
          role: "AXGroup",
          name: "Root",
          children: [
            { ref: "@u1", role: "AXButton", name: "Save File" },
            { ref: "@u2", role: "AXTextField", name: "Filename" },
            {
              ref: "@u3",
              role: "AXSecureTextField",
              name: "Secret",
              value: DESKTOP_CUA_PASSWORD_REDACTED,
              isPassword: true,
            },
            { ref: "@u4", role: "AXButton", name: "Save As" },
            { ref: "@u5", role: "AXButton", name: "Cancel" },
          ],
        },
      ],
      redactedPasswordCount: 1,
      nodeCount: 6,
    };

    const byRole = applyDesktopCuaSnapshotFilter(baseSnapshot, { role: "button" });
    expect(byRole.snapshotId).toBe("snap-filter-1");
    expect(byRole.redactedPasswordCount).toBe(1);
    expect(byRole.tree.map((n) => n.ref)).toEqual(["@u1", "@u4", "@u5"]);
    expect(byRole.nodeCount).toBe(3);

    const byNameAndMax = applyDesktopCuaSnapshotFilter(baseSnapshot, {
      role: "button",
      nameContains: "save",
      maxNodes: 1,
    });
    expect(byNameAndMax.tree.map((n) => n.ref)).toEqual(["@u1"]);
    expect(byNameAndMax.nodeCount).toBe(1);
    expect(byNameAndMax.redactedPasswordCount).toBe(1);
  });

  it("runs semantic helpers, pins single windowId, scrubs typed inputs across logs/result/errors, and supports all finalObserve modes", async () => {
    const dir = makeTempDir();
    const helperPath = createInteractiveMockHelper(dir);
    const bridge = createBridge(helperPath);

    // Warm window cache
    const wins = await bridge.windows();
    expect(wins.windows.length).toBeGreaterThanOrEqual(2);

    // Snapshot with filter via bridge.snapshot
    const filteredSnap = await bridge.snapshot({
      windowId: "win-editor-1",
      filter: { role: "button", nameContains: "save", maxNodes: 2 },
    });
    expect(filteredSnap.redactedPasswordCount).toBe(1);
    expect(filteredSnap.tree.map((n) => n.ref)).toEqual(["@u4", "@u5"]);
    expect(filteredSnap.nodeCount).toBe(2);

    // Multi-step script exercising find, exists, clickMatch, typeText, setValue, pressKey, scroll, focus, waitFor, and scrubbing
    const secretTyped = "MySuperSecretInput_XYZ_7788";
    const resDelta = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "delta_snapshot",
      script: `
        log("before typing:", "${secretTyped}");
        const found = await win.find({ role: "button", nameContains: "Save" });
        const hasSearch = await win.exists({ role: "button", name: "Search" });
        const clicked = await win.clickMatch({ role: "button", nameContains: "Save", index: 1, button: "double" });
        // Attempt to pivot windowId inside opts must be ignored and stay pinned to win-editor-1
        const pivotAttempt = await win.click({ windowId: "win-other-2", target: "@u1" });
        await win.typeText({ target: "@u2", text: "${secretTyped}" });
        await win.setValue({ target: "@u2", text: "__arm_ready_banner__" });
        const waited = await win.waitFor({ nameContains: "Ready Banner", timeoutMs: 2000, pollMs: 50 });
        await win.setValue({ target: "@u2", text: "__arm_spinner_gone__" });
        const waitedGone = await win.waitFor({ nameContains: "Loading Spinner", gone: true, timeoutMs: 2000, pollMs: 50 });
        await win.pressKey({ keys: ["Meta", "s"] });
        await win.scroll({ direction: "down", amount: 300 });
        await win.focus();
        await win.sleep(10);
        log("after typing:", "${secretTyped}");
        return {
          foundRefs: found.matches.map((m) => m.ref),
          hasSearch,
          clickedAction: clicked.action,
          clickedTarget: clicked.matched.ref,
          clickedDetail: clicked.detail,
          pivotDetail: pivotAttempt.detail,
          waitedRef: waited.node?.ref,
          waitedGone: waitedGone.matched,
          echoSecret: "${secretTyped}",
        };
      `,
    });

    expect(resDelta.ok).toBe(true);
    expect(resDelta.windowId).toBe("win-editor-1");
    expect(resDelta.finalSnapshot?.diff?.baseSnapshotId).toBeTruthy();
    expect(resDelta.finalScreenshot).toBeUndefined();
    expect(resDelta.stateSummary.opsExecuted).toBeGreaterThanOrEqual(12);
    expect(resDelta.stateSummary.helperCalls).toBeGreaterThanOrEqual(12);
    expect(resDelta.stateSummary.focused).toBe(true);
    expect(resDelta.stateSummary.lastSnapshotId).toBe(resDelta.finalSnapshot?.snapshotId);
    // Window title secret scrubbed
    expect(resDelta.stateSummary.windowTitle).not.toContain(SYNTHETIC_WINDOW_SECRET);

    // Typed secret MUST be scrubbed from logs (both before and after typeText!) AND result!
    const serialized = JSON.stringify(resDelta);
    expect(serialized).not.toContain(secretTyped);
    expect(resDelta.logs.every((l) => l.includes("[REDACTED_INPUT]"))).toBe(true);

    const payload = resDelta.result as Record<string, unknown>;
    expect(payload.foundRefs).toEqual(["@u4", "@u5"]);
    expect(payload.hasSearch).toBe(true);
    expect(payload.clickedAction).toBe("double_click");
    expect(payload.clickedTarget).toBe("@u5");
    // clickMatch passed snapshotId from its fresh snapshot
    expect(String(payload.clickedDetail)).toContain(":@u5:snap-");
    // Pivot attempt stayed pinned to win-editor-1
    expect(String(payload.pivotDetail)).toContain(":win-editor-1:");
    expect(payload.waitedRef).toBe("@u9");
    expect(payload.waitedGone).toBe(true);
    expect(payload.echoSecret).toBe("[REDACTED_INPUT]");

    // finalObserve: "screenshot"
    const resShot = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "screenshot",
      screenshotFormat: "png",
      script: `return { ok: 1 };`,
    });
    expect(resShot.finalSnapshot).toBeUndefined();
    expect(resShot.finalScreenshot?.mimeType).toBe("image/png");
    expect(resShot.finalScreenshot?.base64).toBe(SAMPLE_PNG_BASE64);

    // finalObserve: "none"
    const resNone = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `return "done";`,
    });
    expect(resNone.finalSnapshot).toBeUndefined();
    expect(resNone.finalScreenshot).toBeUndefined();
    expect(resNone.stateSummary.helperCalls).toBe(0);

    // waitFor timeout returns structured partial-failure result preserving logs, opsExecuted, and recoverySnapshot
    const waitFail = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        log("waiting for ghost");
        await win.waitFor({ nameContains: "DoesNotExistEver", timeoutMs: 120, pollMs: 50 });
      `,
    });
    expect(waitFail.ok).toBe(false);
    expect(waitFail.error).toMatch(/WAIT_FOR_TIMEOUT/);
    expect(waitFail.failedOp).toBe("waitFor");
    expect(waitFail.logs).toEqual(["waiting for ghost"]);
    expect(waitFail.stateSummary.opsExecuted).toBe(1);
    expect(waitFail.recoverySnapshot?.snapshotId).toMatch(/^snap-/);

    // Non-security error echoing typed secret returns structured partial-failure with secret scrubbed!
    const echoFail = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        log("about to trigger echo");
        await win.typeText({ target: "@u2", text: "__trigger_error_echo__" });
      `,
    });
    expect(echoFail.ok).toBe(false);
    expect(echoFail.error).not.toContain("__trigger_error_echo__");
    expect(echoFail.error).toContain("[REDACTED_INPUT]");
    expect(echoFail.logs).toEqual(["about to trigger echo"]);
    expect(echoFail.recoverySnapshot?.snapshotId).toBeTruthy();
  });

  it("supports positional win.* args, Proxy typo hints, win.screenshot() keyframes (<=3, <=512 KiB), win.assert(), win.moveResize(), and HUMAN_INPUT_PREEMPTED", async () => {
    const dir = makeTempDir();
    const helperPath = createInteractiveMockHelper(dir);
    const bridge = createBridge(helperPath);
    await bridge.windows();

    // 1. Positional shorthands, moveResize, assert, and <=3 keyframes
    const posRes = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        const c1 = await win.click("@e1");
        await win.typeText("@u2", "hello-positional");
        await win.pressKey("Enter");
        await win.scroll("down", 250);
        await win.moveResize(10, 20, 900, 600);
        await win.assert(true, "truthy check");
        await win.assert({ role: "button", nameContains: "Search" });
        const k1 = await win.screenshot({ label: "kf-1", crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5, space: "window_norm" } });
        const k2 = await win.screenshot({ label: "kf-2" });
        const k3 = await win.screenshot({ label: "kf-3" });
        return { c1Detail: c1.detail, k1Crop: k1.cropBoundsLogical, k2Id: k2.screenshotId, k3Id: k3.screenshotId };
      `,
    });
    expect(posRes.ok).toBe(true);
    expect(posRes.keyframes).toHaveLength(3);
    expect(posRes.keyframes?.map((k) => k.label)).toEqual(["kf-1", "kf-2", "kf-3"]);
    for (const kf of posRes.keyframes ?? []) {
      expect(kf.screenshot.byteSize).toBeLessThanOrEqual(512 * 1024);
    }
    const posPayload = posRes.result as Record<string, unknown>;
    expect(String(posPayload.c1Detail)).toContain(":@e1:");
    expect(posPayload.k1Crop).toEqual({ x: 100, y: 80, width: 320, height: 200 });

    // 2. 4th win.screenshot() exceeds keyframe cap -> structured partial failure preserving first 3 keyframes & logs
    const capRes = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        log("taking 4 shots");
        await win.screenshot({ label: "s1" });
        await win.screenshot({ label: "s2" });
        await win.screenshot({ label: "s3" });
        await win.screenshot({ label: "s4" });
      `,
    });
    expect(capRes.ok).toBe(false);
    expect(capRes.error).toContain("DESKTOP_CUA_SCRIPT_KEYFRAME_LIMIT");
    expect(capRes.keyframes).toHaveLength(3);
    expect(capRes.logs).toEqual(["taking 4 shots"]);
    expect(capRes.recoverySnapshot?.snapshotId).toBeTruthy();

    // 3. Proxy typo hints on unknown win.* method (clcik -> click, tap -> click)
    const typoRes = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        log("trying typo");
        await win.clcik("@u1");
      `,
    });
    expect(typoRes.ok).toBe(false);
    expect(typoRes.error).toContain('Unknown win method "clcik"');
    expect(typoRes.error).toContain('did you mean "win.click"');
    expect(typoRes.error).toContain("Available win.* methods:");
    expect(typoRes.logs).toEqual(["trying typo"]);

    // 4. Failing win.assert() produces structured partial-failure with logs + opsExecuted + recoverySnapshot
    const assertFail = await bridge.script({
      windowId: "win-editor-1",
      finalObserve: "none",
      script: `
        await win.click("@u1");
        log("clicked before assert");
        await win.assert({ nameContains: "NonExistentBadge" }, "Badge should be visible");
      `,
    });
    expect(assertFail.ok).toBe(false);
    expect(assertFail.error).toContain("ASSERTION_FAILED: Badge should be visible");
    expect(assertFail.failedOp).toBe("assert");
    expect(assertFail.logs).toEqual(["clicked before assert"]);
    expect(assertFail.stateSummary.opsExecuted).toBe(2);
    expect(assertFail.recoverySnapshot?.snapshotId).toBeTruthy();

    // 5. HUMAN_INPUT_PREEMPTED aborts multi-step script immediately (cannot be swallowed in try/catch!)
    let preemptErr: unknown;
    try {
      await bridge.script({
        windowId: "win-editor-1",
        finalObserve: "none",
        script: `
          await win.setValue({ target: "@u2", text: "__arm_human_preempt_mouse__" });
          try {
            await win.click("@u1");
          } catch (e) {
            return "swallowed";
          }
        `,
      });
    } catch (err) {
      preemptErr = err;
    }
    expect(preemptErr).toBeInstanceOf(DesktopCuaError);
    expect((preemptErr as DesktopCuaError).code).toBe("HUMAN_INPUT_PREEMPTED");

    // 6. HUMAN_INPUT_PREEMPTED also aborts runFlow cleanly without downgrading to needs_heal!
    let flowPreemptErr: unknown;
    try {
      await bridge.runFlow({
        windowId: "win-editor-1",
        finalObserve: "none",
        flow: {
          slug: "preempt-flow",
          version: 1,
          title: "Preempt Test",
          appId: "com.example.editor",
          platform: "any",
          inputs: [],
          steps: [
            {
              id: "s1",
              op: "set_value",
              locators: [{ strategy: "role_name", role: "textfield", name: "Search Input" }],
              value: "__arm_human_preempt_escape__",
              optional: false,
            },
            {
              id: "s2",
              op: "click",
              locators: [{ strategy: "role_name", role: "button", name: "Search" }],
              optional: false,
            },
          ],
          assertions: [],
        },
      });
    } catch (err) {
      flowPreemptErr = err;
    }
    expect(flowPreemptErr).toBeInstanceOf(DesktopCuaError);
    expect((flowPreemptErr as DesktopCuaError).code).toBe("HUMAN_INPUT_PREEMPTED");
  });

  it("serializes concurrent calls via outer withWindowLock, aborts on PASSWORD_FIELD_BLOCKED, and fails closed on mid-script identity swap", async () => {
    const dir = makeTempDir();
    const helperPath = createInteractiveMockHelper(dir);
    const bridge = createBridge(helperPath);
    await bridge.windows();

    // 1. Concurrent call serialization: script runs two slow actions; concurrent bridge.action MUST wait until script finishes!
    const events: string[] = [];
    const scriptPromise = bridge
      .script({
        windowId: "win-editor-1",
        finalObserve: "none",
        script: `
          await win.typeText({ target: "@u2", text: "__slow_action__" });
          await win.typeText({ target: "@u2", text: "__slow_action__" });
          return "script-done";
        `,
      })
      .then((r) => {
        events.push("script_finished");
        return r;
      });

    // Wait briefly so script acquires the outer withWindowLock first
    await new Promise((r) => setTimeout(r, 30));
    const concurrentActionPromise = bridge
      .action({ windowId: "win-editor-1", action: "focus" })
      .then((r) => {
        events.push("concurrent_action_finished");
        return r;
      });

    await Promise.all([scriptPromise, concurrentActionPromise]);
    expect(events).toEqual(["script_finished", "concurrent_action_finished"]);

    // 2. PASSWORD_FIELD_BLOCKED cannot be swallowed even inside try/catch and preserves DesktopCuaError.code
    let pwdErr: unknown;
    try {
      await bridge.script({
        windowId: "win-editor-1",
        finalObserve: "none",
        script: `
          try {
            await win.typeText({ target: "@u3", text: "super-secret-password-val" });
          } catch (e) {
            return "swallowed";
          }
        `,
      });
    } catch (err) {
      pwdErr = err;
    }
    expect(pwdErr).toBeInstanceOf(DesktopCuaError);
    expect((pwdErr as DesktopCuaError).code).toBe("PASSWORD_FIELD_BLOCKED");
    expect((pwdErr as DesktopCuaError).message).not.toContain("super-secret-password-val");

    // 3. Pinned identity swap mid-script to denylisted app fails closed immediately (cannot be caught)
    let swapErr: unknown;
    try {
      await bridge.script({
        windowId: "win-identity-swap",
        finalObserve: "none",
        script: `
          await win.snapshot();
          try {
            await win.snapshot();
          } catch (e) {
            return "swallowed";
          }
        `,
      });
    } catch (err) {
      swapErr = err;
    }
    expect(swapErr).toBeInstanceOf(DesktopCuaError);
    expect((swapErr as DesktopCuaError).code).toBe("APP_DENYLISTED");
  });
});
