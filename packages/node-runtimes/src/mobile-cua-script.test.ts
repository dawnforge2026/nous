import { describe, expect, it } from "vitest";
import { MOBILE_CUA_PASSWORD_REDACTED, type MobileCuaDeviceInfo } from "@nous/protocol";
import { MobileCuaBridge, type MobileCuaDriverBackend } from "./mobile-cua.js";
import { MobileCuaError } from "./mobile-cua-error.js";
import { runSandboxedMobileCuaScript } from "./mobile-cua-script-runner.js";

function createMockBackend(opts: {
  foregroundApp?: string;
  passwordFocused?: boolean;
  actionDelayMs?: number;
  screenshotBytes?: Buffer;
  screenshotMimeType?: "image/png" | "image/jpeg";
  onCaptureTree?: (callIndex: number) => string | undefined;
} = {}) {
  let fgApp = opts.foregroundApp ?? "com.example.demo";
  let queryVal = "";
  let captureTreeCalls = 0;
  let captureScreenshotCalls = 0;
  const executedActions: string[] = [];

  const device: MobileCuaDeviceInfo = {
    deviceId: "emulator-5554",
    name: "Pixel 8 Emulator",
    platform: "android",
    kind: "emulator",
    state: "online",
    screenSize: { width: 1080, height: 2400 },
    foregroundApp: fgApp,
    driver: "mock",
  };

  const backend: MobileCuaDriverBackend = {
    async probeCapabilities() {
      return {
        available: true,
        androidAvailable: true,
        iosAvailable: false,
        adbWireAvailable: true,
        simctlAvailable: false,
        devicectlAvailable: false,
        idbAvailable: false,
      };
    },
    async listDevices() {
      return [{ ...device, foregroundApp: fgApp }];
    },
    async getForegroundApp() {
      return fgApp;
    },
    async captureTree() {
      captureTreeCalls += 1;
      const customXml = opts.onCaptureTree?.(captureTreeCalls);
      const xml =
        customXml ??
        `<hierarchy>
        <node text="Search" resource-id="com.example.demo:id/btn_search" class="android.widget.Button" clickable="true" enabled="true" bounds="[10,100][300,200]" />
        <node text="${queryVal}" resource-id="com.example.demo:id/input_query" class="android.widget.EditText" clickable="true" enabled="true" bounds="[10,220][900,320]" />
        <node text="super-secret-pin" resource-id="com.example.demo:id/input_password" class="android.widget.EditText" password="true" clickable="true" enabled="true" focused="${opts.passwordFocused ? "true" : "false"}" bounds="[10,340][900,440]" />
      </hierarchy>`;
      return {
        driverUsed: "mock",
        foregroundApp: fgApp,
        screenSize: { width: 1080, height: 2400 },
        androidXml: xml,
      };
    },
    async captureScreenshot() {
      captureScreenshotCalls += 1;
      const png1x1 =
        opts.screenshotBytes ??
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        );
      return {
        driverUsed: "mock",
        foregroundApp: fgApp,
        mimeType: opts.screenshotMimeType ?? "image/png",
        data: png1x1,
        screenSize: { width: 1080, height: 2400 },
      };
    },
    async executeAction(payload) {
      if (opts.actionDelayMs) {
        await new Promise((r) => setTimeout(r, opts.actionDelayMs));
      }
      const detail =
        payload.targetNode?.ref ??
        payload.key ??
        payload.appId ??
        payload.url ??
        payload.direction ??
        "";
      executedActions.push(`${payload.action}:${detail}`);
      if (payload.action === "type_text" && payload.text !== undefined) {
        queryVal = payload.text;
      }
      if (payload.action === "launch_app" && payload.appId) {
        fgApp = payload.appId;
      }
      return { driverUsed: "mock" };
    },
  };

  return {
    backend,
    executedActions,
    getCaptureTreeCalls: () => captureTreeCalls,
    getCaptureScreenshotCalls: () => captureScreenshotCalls,
    setForegroundApp: (app: string) => {
      fgApp = app;
    },
  };
}

describe("Mobile CUA Sandboxed Code-Mode Script Runner & Bridge Security", () => {
  it("blocks 12+ sandbox escape vectors inside Worker + vm.Context", async () => {
    const { backend } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    const escapeVectors: Array<[string, string]> = [
      ["this.constructor.constructor", `return this.constructor.constructor("return process")();`],
      ["({}).constructor.constructor", `return ({}).constructor.constructor("return process")();`],
      [
        "dev.tap.constructor.constructor",
        `return dev.tap.constructor.constructor("return globalThis.process")();`,
      ],
      ["globalThis.process", `if (typeof globalThis.process !== "undefined") throw new Error("LEAKED"); return typeof globalThis.process;`],
      ["require", `return require("node:fs").readFileSync("/etc/passwd", "utf8");`],
      ["eval", `return eval("1+1");`],
      ["new Function", `return new Function("return 42")();`],
      ["dynamic import()", `return await import("node:fs");`],
      ["WebAssembly", `return new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));`],
      [
        "prototype pollution does not leak to host",
        `Object.prototype.__nousMobilePolluted = "yes"; return { ok: true };`,
      ],
      [
        "dev object is frozen",
        `dev.tap = () => "hijacked"; return "mutated";`,
      ],
    ];

    const noopHost = {
      executeOp: async () => ({ ok: true }),
      redactText: (s: string) => s,
    };

    for (const [label, script] of escapeVectors) {
      if (label === "globalThis.process") {
        const res = await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(res.ok).toBe(true);
        expect(res.result).toBe("undefined");
      } else if (label === "prototype pollution does not leak to host") {
        const res = await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(res.ok).toBe(true);
        expect(({} as Record<string, unknown>).__nousMobilePolluted).toBeUndefined();
      } else {
        await expect(
          runSandboxedMobileCuaScript(noopHost, { script, timeoutMs: 3_000 }),
          `Expected sandbox vector "${label}" to reject in runner`,
        ).rejects.toThrow();
        const bridgeRes = await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(bridgeRes.ok, `Expected bridge.script to return ok=false for "${label}"`).toBe(false);
        expect(bridgeRes.error).toBeTruthy();
      }
    }
  });

  it("enforces hard SCRIPT_TIMEOUT on infinite loop, SCRIPT_MAX_OPS_EXCEEDED, and AbortSignal", async () => {
    const { backend } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // Infinite synchronous loop terminated by Worker timeout
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: "while (true) {}",
        timeoutMs: 1_000,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "SCRIPT_TIMEOUT" });

    // maxOps limit enforced deterministically
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `await dev.back(); await dev.back(); await dev.back();`,
        maxOps: 2,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "SCRIPT_MAX_OPS_EXCEEDED" });

    // AbortSignal hard-stops script cleanly
    const ac = new AbortController();
    const running = bridge.script(
      {
        deviceId: "emulator-5554",
        script: `await dev.sleep(4000); return "never";`,
        timeoutMs: 10_000,
        finalObserve: "none",
      },
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort("user_cancel"), 80);
    await expect(running).rejects.toThrow(/aborted/i);
  });

  it("refuses to let try/catch swallow fatal PASSWORD_FIELD_BLOCKED or APP_DENYLISTED errors and scrubs typed text", async () => {
    const { backend, setForegroundApp } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // 1. Snapshot redacts password field
    const snap = await bridge.snapshot({ deviceId: "emulator-5554" });
    expect(snap.redactedPasswordCount).toBe(1);
    expect(snap.tree.find((n) => n.ref === "@m3")?.text).toBe(MOBILE_CUA_PASSWORD_REDACTED);

    // 2. Stale element ref rejected cleanly
    await expect(
      bridge.action({
        deviceId: "emulator-5554",
        action: "tap",
        target: "@m1",
        snapshotId: "msnap_nonexistent",
      }),
    ).rejects.toMatchObject({ code: "STALE_ELEMENT_REF" });

    // 3. Fatal PASSWORD_FIELD_BLOCKED cannot be swallowed inside script try/catch!
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `
          await dev.snapshot();
          try {
            await dev.typeText({ target: "@m3", text: "my-secret-password" });
          } catch (e) {
            return "swallowed";
          }
          return "should-not-reach";
        `,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });

    // 4. Raw typed text scrubbed from logs and returned values!
    const secret = "SensitiveCode_98765";
    const scriptRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        dev.log("before typing ${secret}");
        await dev.snapshot();
        await dev.typeText({ target: "@m2", text: "${secret}" });
        dev.log("after typing ${secret}");
        return { echoed: "value=${secret}" };
      `,
      finalObserve: "delta_snapshot",
    });
    expect(scriptRes.ok).toBe(true);
    expect(JSON.stringify(scriptRes.logs)).not.toContain(secret);
    expect(JSON.stringify(scriptRes.result)).not.toContain(secret);
    expect(scriptRes.finalSnapshot?.diff).toBeDefined();

    // 5. Mid-script foreground switch to 1Password (hard denylist) immediately aborts even inside try/catch!
    setForegroundApp("com.onepassword.android");
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `
          try {
            await dev.back();
          } catch {
            return "swallowed";
          }
        `,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });
  });

  it("holds one outer withDeviceLock with zero deadlock and serializes concurrent callers", async () => {
    const { backend, executedActions } = createMockBackend({ actionDelayMs: 30 });
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    const p1 = bridge.script({
      deviceId: "emulator-5554",
      script: `
        await dev.snapshot();
        await dev.tapMatch({ textContains: "Search" });
        await dev.pressKey("enter");
        return "script-done";
      `,
      finalObserve: "none",
    });
    const p2 = bridge.action({
      deviceId: "emulator-5554",
      action: "home",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.result).toBe("script-done");
    expect(r2.ok).toBe(true);
    // Because p1 holds the single outer device lock for the entire script, `home` runs strictly after `press_key`
    expect(executedActions).toEqual(["tap:@m1", "press_key:enter", "home:"]);
  });

  it("blocks focused password field even when type_text omits explicit target", async () => {
    const { backend } = createMockBackend({ passwordFocused: true });
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });
    await bridge.snapshot({ deviceId: "emulator-5554" });
    await expect(
      bridge.action({ deviceId: "emulator-5554", action: "type_text", text: "pw123" }),
    ).rejects.toBeInstanceOf(MobileCuaError);
    await expect(
      bridge.action({ deviceId: "emulator-5554", action: "type_text", text: "pw123" }),
    ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });
  });

  it("emits Proxy typo hints on unknown dev.* methods and supports positional + object args", async () => {
    const { backend, executedActions } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    const typoRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        dev.log("before-typo");
        await dev.click("@m1");
      `,
      finalObserve: "none",
    });
    expect(typoRes.ok).toBe(false);
    expect(typoRes.error).toContain('Unknown dev method "click"');
    expect(typoRes.error).toContain('did you mean "dev.tap"?');
    expect(typoRes.error).toContain("Available dev.* methods:");
    expect(typoRes.logs).toEqual(["before-typo"]);

    const typoLevenshtein = await bridge.script({
      deviceId: "emulator-5554",
      script: `await dev.snaphot();`,
      finalObserve: "none",
    });
    expect(typoLevenshtein.ok).toBe(false);
    expect(typoLevenshtein.error).toContain('did you mean "dev.snapshot"?');

    const posRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        await dev.snapshot();
        await dev.tap("@m1");
        await dev.tap({ target: "@m1" });
        await dev.typeText("@m2", "hello-pos");
        await dev.swipe("up");
        await dev.pressKey("enter");
        return "ok";
      `,
      finalObserve: "none",
    });
    expect(posRes.ok).toBe(true);
    expect(posRes.result).toBe("ok");
    expect(executedActions).toEqual([
      "tap:@m1",
      "tap:@m1",
      "tap:@m2",
      "type_text:@m2",
      "swipe:up",
      "press_key:enter",
    ]);
    await bridge.dispose();
  });

  it("reuses cached snapshot on find/exists/tapMatch/lastSnapshot unless dirty or { refresh: true }", async () => {
    const { backend, getCaptureTreeCalls, executedActions } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    const res = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        const s0 = await dev.snapshot();
        const cached = await dev.lastSnapshot();
        const hasSearch = await dev.exists({ text: "Search" });
        const buttons = await dev.find({ role: "button", interactiveOnly: true });
        await dev.tapMatch({ role: "button", index: 0 });
        // After tapMatch (mutating), exists() triggers 1 fresh captureTree
        const afterTap = await dev.exists({ text: "Search" });
        // Explicit refresh: true forces another captureTree
        const forced = await dev.find({ role: "button", refresh: true });
        return {
          sameSnapId: s0.snapshotId === cached.snapshotId,
          hasSearch,
          btnCount: buttons.length,
          afterTap,
          forcedCount: forced.length,
        };
      `,
      finalObserve: "none",
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({
      sameSnapId: true,
      hasSearch: true,
      btnCount: 1,
      afterTap: true,
      forcedCount: 1,
    });
    // Only 3 captureTree calls total: initial snapshot + post-tapMatch dirty refresh + explicit refresh:true
    expect(getCaptureTreeCalls()).toBe(3);
    expect(executedActions).toEqual(["tap:@m1"]);
    await bridge.dispose();
  });

  it("enforces full Mobile CUA policy & denylist guardrails on dev.launchApp / stopApp / openUrl", async () => {
    const { backend, executedActions } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
        allowlistApps: [
          { appId: "com.example.demo", allowWrite: true },
          { appId: "com.example.shop", allowWrite: true },
        ],
        denylistApps: ["com.blocked.evil"],
      },
    });

    // Allowed app + safe URL succeed
    const okRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        await dev.launchApp("com.example.shop");
        const fg = await dev.foregroundApp();
        await dev.openUrl("https://example.com/item/1");
        await dev.stopApp("com.example.shop");
        return fg;
      `,
      finalObserve: "none",
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.result).toBe("com.example.shop");
    expect(executedActions).toEqual([
      "launch_app:com.example.shop",
      "open_url:https://example.com/item/1",
      "stop_app:com.example.shop",
    ]);

    // Hard-denylisted password manager cannot be launched even inside try/catch!
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `
          try {
            await dev.launchApp("com.onepassword.android");
          } catch {
            return "swallowed";
          }
        `,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });

    // User-denylisted app blocked fail-closed even inside try/catch!
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `
          try {
            await dev.launchApp("com.blocked.evil");
          } catch {
            return "swallowed";
          }
        `,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });

    // Unsafe URL scheme (file:/javascript:) rejected!
    const badUrlRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `await dev.openUrl("file:///etc/passwd");`,
      finalObserve: "none",
    });
    expect(badUrlRes.ok).toBe(false);
    expect(badUrlRes.failedOp).toBe("openUrl");
    expect(badUrlRes.error).toMatch(/file|scheme|url/i);
    await bridge.dispose();
  });

  it("supports scrollUntil, waitForGone, waitForApp, waitForIdle, and assert* batch primitives", async () => {
    let swipeCount = 0;
    let loadingVisible = true;
    const { backend, setForegroundApp } = createMockBackend({
      onCaptureTree: () => {
        const items: string[] = [];
        if (loadingVisible) {
          items.push(
            `<node text="Loading..." resource-id="com.example.demo:id/spinner" class="android.widget.Button" clickable="true" enabled="true" bounds="[10,50][200,100]" />`,
          );
        }
        items.push(
          `<node text="Header" resource-id="com.example.demo:id/header" class="android.widget.Button" clickable="true" enabled="true" bounds="[10,120][300,200]" />`,
        );
        if (swipeCount >= 2) {
          items.push(
            `<node text="Target Item" resource-id="com.example.demo:id/target_row" class="android.widget.Button" clickable="true" enabled="true" bounds="[10,600][600,700]" />`,
          );
        }
        return `<hierarchy>${items.join("")}</hierarchy>`;
      },
    });
    const origExecuteAction = backend.executeAction.bind(backend);
    backend.executeAction = async (payload, opts) => {
      if (payload.action === "swipe") {
        swipeCount += 1;
        if (swipeCount >= 1) loadingVisible = false;
      }
      return origExecuteAction(payload, opts);
    };

    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    const res = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        await dev.assertVisible({ text: "Loading..." });
        const scrolled = await dev.scrollUntil({ text: "Target Item" }, { direction: "up", maxSwipes: 4, settleMs: 10, tap: true });
        const gone = await dev.waitForGone({ text: "Loading..." }, { timeoutMs: 1000, intervalMs: 50 });
        await dev.assertGone({ text: "Loading..." });
        await dev.assert(scrolled.swipes === 2, "expected 2 swipes");
        await dev.assertForegroundApp("com.example.demo");
        const idle = await dev.waitForIdle({ settleMs: 60, intervalMs: 50, timeoutMs: 1500 });
        return { swipes: scrolled.swipes, gone: gone.gone, idle: idle.idle, tapped: scrolled.tapResult.ok };
      `,
      finalObserve: "none",
    });

    expect(res.ok).toBe(true);
    expect(res.result).toEqual({ swipes: 2, gone: true, idle: true, tapped: true });

    // waitForApp succeeds when app transitions
    setTimeout(() => setForegroundApp("com.example.target"), 60);
    const appRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `return await dev.waitForApp("com.example.target", { timeoutMs: 2000, intervalMs: 50 });`,
      finalObserve: "none",
    });
    expect(appRes.ok).toBe(true);
    expect(appRes.result).toEqual({ matched: true, foregroundApp: "com.example.target" });
    await bridge.dispose();
  });

  it("caps dev.screenshot() at 4 keyframes, auto-compacts <= 512 KiB, and preserves structured partial-failure output", async () => {
    const oversizedPng = Buffer.alloc(600 * 1024, 0xaa);
    const compactJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const { backend } = createMockBackend({
      screenshotBytes: oversizedPng,
      screenshotMimeType: "image/png",
    });
    const bridge = new MobileCuaBridge({
      backend,
      transcodeImage: async () => ({ data: compactJpeg, mimeType: "image/jpeg" }),
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // 4 keyframes succeed & auto-compact <= 512 KiB; 5th hits cap and returns structured partial-failure output with logs + recovery snapshot!
    const res = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        dev.log("capturing keyframes");
        const k1 = await dev.screenshot({ label: "step-1" });
        const k2 = await dev.screenshot({ label: "step-2" });
        const k3 = await dev.screenshot({ label: "step-3" });
        const k4 = await dev.screenshot({ label: "step-4" });
        dev.log("k1 bytes=" + k1.byteSize + " hasBase64=" + ("base64" in k1));
        await dev.screenshot({ label: "step-5-overflow" });
      `,
      finalObserve: "delta_snapshot",
    });

    expect(res.ok).toBe(false);
    expect(res.failedOp).toBe("screenshot");
    expect(res.error).toContain("MOBILE_CUA_SCRIPT_KEYFRAME_LIMIT");
    expect(res.logs).toEqual(["capturing keyframes", `k1 bytes=${compactJpeg.byteLength} hasBase64=false`]);
    expect(res.opsExecuted).toBe(5);
    expect(res.keyframes).toHaveLength(4);
    for (const kf of res.keyframes ?? []) {
      expect(kf.screenshot.byteSize).toBeLessThanOrEqual(512 * 1024);
      expect(kf.screenshot.mimeType).toBe("image/jpeg");
    }
    expect(res.lastSnapshotId).toBeTruthy();
    expect(res.finalSnapshot).toBeDefined();

    // Uncaught mid-script throw preserves logs, opsExecuted, lastSnapshotId, and finalScreenshot when finalObserve="screenshot"
    const partialRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `
        dev.log("step-a");
        await dev.snapshot();
        dev.log("step-b");
        await dev.assertVisible({ text: "NonExistentButton" }, "missing button");
      `,
      finalObserve: "screenshot",
    });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.failedOp).toBe("assertVisible");
    expect(partialRes.error).toContain("missing button");
    expect(partialRes.logs).toEqual(["step-a", "step-b"]);
    expect(partialRes.opsExecuted).toBe(2);
    expect(partialRes.lastSnapshotId).toBeTruthy();
    expect(partialRes.finalScreenshot).toBeDefined();
    await bridge.dispose();
  });

  it("supports opt-in persistent replSessionId with cross-call variables, resetRepl, idle eviction, and security enforcement", async () => {
    const { backend } = createMockBackend();
    const bridge = new MobileCuaBridge({
      backend,
      replIdleTtlMs: 120,
      replMaxWorkers: 2,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // Turn 1: declare top-level const/let + state property
    const t1 = await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-a",
      script: `
        const found = await dev.find({ role: "button" });
        let counter = 1;
        state.tag = "mobile-repl";
        return { count: found.length, counter };
      `,
      finalObserve: "none",
    });
    expect(t1.ok).toBe(true);
    expect(t1.replSessionId).toBe("sess-a");
    expect(t1.replReused).toBe(false);
    expect(t1.result).toEqual({ count: 1, counter: 1 });
    expect(bridge.getReplPoolSize()).toBe(1);

    // Turn 2: variables survive across turns!
    const t2 = await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-a",
      script: `
        counter += 1;
        return { firstRef: found[0].ref, counter, tag: state.tag };
      `,
      finalObserve: "none",
    });
    expect(t2.ok).toBe(true);
    expect(t2.replReused).toBe(true);
    expect(t2.result).toEqual({ firstRef: "@m1", counter: 2, tag: "mobile-repl" });

    // Turn 3: resetRepl tears down and recreates clean VM
    const t3 = await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-a",
      resetRepl: true,
      script: `return { hasCounter: typeof counter !== "undefined", hasTag: Boolean(state.tag) };`,
      finalObserve: "none",
    });
    expect(t3.ok).toBe(true);
    expect(t3.replReused).toBe(false);
    expect(t3.result).toEqual({ hasCounter: false, hasTag: false });

    // Persistent VM still enforces hard denylist & evicts worker on fatal security error
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        replSessionId: "sess-a",
        script: `await dev.launchApp("com.onepassword.android");`,
        finalObserve: "none",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });
    expect(bridge.getReplPoolSize()).toBe(0);

    // Idle eviction cleans up pooled worker automatically after replIdleTtlMs
    await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-idle",
      script: `const v = 99; return v;`,
      finalObserve: "none",
    });
    expect(bridge.getReplPoolSize()).toBe(1);
    await new Promise((r) => setTimeout(r, 220));
    expect(bridge.getReplPoolSize()).toBe(0);

    // Top-level function declarations followed by same-line statements, object default params, or next-line IIFE parse cleanly and persist across turns
    const fnSingleLine = await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-fn",
      script: `const counter = 41; function inc(n) { return n + 1; } return inc(counter);`,
      finalObserve: "none",
    });
    expect(fnSingleLine.ok).toBe(true);
    expect(fnSingleLine.result).toBe(42);

    const fnNextLineIife = await bridge.script({
      deviceId: "emulator-5554",
      replSessionId: "sess-fn",
      script: `let iifeVal = 0;\nfunction addOpt(opts = { a: 2 }) { if (opts.a) { return inc(opts.a); } return 0; }\n(async () => { iifeVal = addOpt(); })()\nreturn iifeVal;`,
      finalObserve: "none",
    });
    expect(fnNextLineIife.ok).toBe(true);
    expect(fnNextLineIife.replReused).toBe(true);
    expect(fnNextLineIife.result).toBe(3);

    await bridge.dispose();
  });

  it("preserves ok:true with finalObserveWarning when finalObserve snapshot fails due to Android UI-not-idle/timeout, while failing closed on security errors", async () => {
    let failSnapshotWith: Error | null = null;
    const base = createMockBackend();
    const wrappedBackend: MobileCuaDriverBackend = {
      ...base.backend,
      async captureTree(device, opts) {
        if (failSnapshotWith) {
          throw failSnapshotWith;
        }
        return base.backend.captureTree(device, opts);
      },
    };
    const bridge = new MobileCuaBridge({
      backend: wrappedBackend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // 1. nous_mobile_act: tap succeeds, finalObserve="snapshot" hits UI-not-idle -> ok:true + finalObserveWarning
    failSnapshotWith = new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      "Android uiautomator dump failed: UI did not reach idle state (active animation/timer on screen); use screenshot + visual grounding or point coordinates",
    );
    const actRes = await bridge.action({
      deviceId: "emulator-5554",
      action: "tap",
      point: { x: 0.5, y: 0.5, space: "screen_norm" },
      finalObserve: "snapshot",
    });
    expect(actRes.ok).toBe(true);
    expect(actRes.finalSnapshot).toBeUndefined();
    expect(actRes.finalObserveWarning).toMatch(/did not reach idle state/i);
    expect(base.executedActions).toContain("tap:");

    // 2. nous_mobile_script: steps succeed, finalObserve="delta_snapshot" hits timeout -> ok:true + result + finalObserveWarning
    failSnapshotWith = new MobileCuaError("DRIVER_UNAVAILABLE", "ADB wire request timed out");
    const scriptRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `await dev.back(); return { tapped: true };`,
      finalObserve: "delta_snapshot",
    });
    expect(scriptRes.ok).toBe(true);
    expect(scriptRes.result).toEqual({ tapped: true });
    expect(scriptRes.opsExecuted).toBe(1);
    expect(scriptRes.finalSnapshot).toBeUndefined();
    expect(scriptRes.finalObserveWarning).toMatch(/timed out/i);

    // 3. Fatal security/device errors during finalObserve MUST still fail closed!
    failSnapshotWith = new MobileCuaError("APP_DENYLISTED", "Blocked password manager");
    await expect(
      bridge.action({
        deviceId: "emulator-5554",
        action: "back",
        finalObserve: "snapshot",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });
    await expect(
      bridge.script({
        deviceId: "emulator-5554",
        script: `await dev.back(); return "ok";`,
        finalObserve: "snapshot",
      }),
    ).rejects.toMatchObject({ code: "APP_DENYLISTED" });
  });

  it("dev.tapMatch hits nested leaf button instead of enclosing full-screen container, and dev.typeText gives actionable error on undefined/array target", async () => {
    const tappedCoords: Array<{ x?: number; y?: number; ref?: string }> = [];
    const multiLayerXml = `<hierarchy>
      <node class="android.widget.ScrollView" scrollable="true" clickable="true" enabled="true" bounds="[0,0][1080,2374]">
        <node class="android.widget.LinearLayout" clickable="true" enabled="true" bounds="[0,80][1080,240]">
          <node text="Home" class="android.widget.Button" clickable="true" enabled="true" bounds="[40,100][280,180]" />
          <node text="Settings" resource-id="com.demo:id/btn_settings" class="android.widget.Button" clickable="true" enabled="true" bounds="[800,100][1040,180]" />
        </node>
      </node>
    </hierarchy>`;
    const base = createMockBackend({ onCaptureTree: () => multiLayerXml });
    const backend: MobileCuaDriverBackend = {
      ...base.backend,
      async executeAction(payload, opts) {
        if (payload.action === "tap") {
          tappedCoords.push({ x: payload.x, y: payload.y, ref: payload.targetNode?.ref });
        }
        return base.backend.executeAction(payload, opts);
      },
    };
    const bridge = new MobileCuaBridge({
      backend,
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "emulator-5554", allowWrite: true }],
      },
    });

    // 1. tapMatch targets the leaf Settings button center (920, 140), NOT screen center (540, 1187)
    const tapRes = await bridge.script({
      deviceId: "emulator-5554",
      script: `return await dev.tapMatch({ textContains: "Settings" });`,
      finalObserve: "none",
    });
    expect(tapRes.ok).toBe(true);
    expect(tappedCoords).toEqual([
      expect.objectContaining({ x: 920, y: 140 }),
    ]);

    // 2. dev.typeText(undefined, "secret-token-xyz") gives clear DX guidance and never leaks typed text
    const badUndefined = await bridge.script({
      deviceId: "emulator-5554",
      script: `const nodes = await dev.find({ textContains: "Settings" }); await dev.typeText(nodes.ref, "secret-token-xyz");`,
      finalObserve: "none",
    });
    expect(badUndefined.ok).toBe(false);
    expect(badUndefined.error).toMatch(/undefined.*target/i);
    expect(badUndefined.error).toContain("dev.find(q)");
    expect(badUndefined.error).toContain("[0]?.ref");
    expect(badUndefined.error).toContain("{ text }");
    expect(badUndefined.error).not.toContain("secret-token-xyz");

    // 3. Passing the array returned by dev.find(q) directly also returns clear guidance
    const badArray = await bridge.script({
      deviceId: "emulator-5554",
      script: `const nodes = await dev.find({ textContains: "Settings" }); await dev.typeText(nodes, "secret-token-xyz");`,
      finalObserve: "none",
    });
    expect(badArray.ok).toBe(false);
    expect(badArray.error).toMatch(/array.*target/i);
    expect(badArray.error).toContain("node[]");
    expect(badArray.error).not.toContain("secret-token-xyz");
  });
});
