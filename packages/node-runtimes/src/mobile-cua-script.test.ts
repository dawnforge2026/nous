import { describe, expect, it } from "vitest";
import { MOBILE_CUA_PASSWORD_REDACTED, type MobileCuaDeviceInfo } from "@nous/protocol";
import { MobileCuaBridge, type MobileCuaDriverBackend } from "./mobile-cua.js";
import { MobileCuaError } from "./mobile-cua-error.js";

function createMockBackend(opts: {
  foregroundApp?: string;
  passwordFocused?: boolean;
  actionDelayMs?: number;
} = {}) {
  let fgApp = opts.foregroundApp ?? "com.example.demo";
  let queryVal = "";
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
      const xml = `<hierarchy>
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
      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      return {
        driverUsed: "mock",
        foregroundApp: fgApp,
        mimeType: "image/png",
        data: png1x1,
        screenSize: { width: 1080, height: 2400 },
      };
    },
    async executeAction(payload) {
      if (opts.actionDelayMs) {
        await new Promise((r) => setTimeout(r, opts.actionDelayMs));
      }
      executedActions.push(`${payload.action}:${payload.targetNode?.ref ?? payload.key ?? ""}`);
      if (payload.action === "type_text" && payload.text !== undefined) {
        queryVal = payload.text;
      }
      return { driverUsed: "mock" };
    },
  };

  return {
    backend,
    executedActions,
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
        "forbidden dev.launchApp",
        `if (typeof dev.launchApp !== "undefined") throw new Error("EXPOSED"); return "safe";`,
      ],
      [
        "prototype pollution does not leak to host",
        `Object.prototype.__nousMobilePolluted = "yes"; return { ok: true };`,
      ],
      [
        "dev object is frozen",
        `dev.tap = () => "hijacked"; return "mutated";`,
      ],
    ];

    for (const [label, script] of escapeVectors) {
      if (label === "globalThis.process") {
        const res = await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(res.result).toBe("undefined");
      } else if (label === "forbidden dev.launchApp") {
        const res = await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(res.result).toBe("safe");
      } else if (label === "prototype pollution does not leak to host") {
        await bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" });
        expect(({} as Record<string, unknown>).__nousMobilePolluted).toBeUndefined();
      } else {
        await expect(
          bridge.script({ deviceId: "emulator-5554", script, finalObserve: "none" }),
          `Expected sandbox vector "${label}" to reject`,
        ).rejects.toThrow();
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
});
