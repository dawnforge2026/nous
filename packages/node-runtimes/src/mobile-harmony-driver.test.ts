import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOBILE_CUA_PASSWORD_REDACTED, type MobileCuaFlow } from "@nous/protocol";
import { AdbWireClient } from "./mobile-adb-wire.js";
import { MobileCuaBridge } from "./mobile-cua.js";
import {
  computeHarmonySwipeVelocity,
  escapeRemotePosixShellArg,
  HARMONY_UITEST_KEY_EVENTS,
  HarmonyHdcAdapter,
  isLikelyHarmonyEmulator,
  MOBILE_HARMONY_MAX_SCREENSHOT_BYTES,
  parseHarmonyAppTarget,
  parseHarmonyForegroundApp,
  parseHarmonyListTargets,
  parseHarmonyScreenSize,
  resolveHdcBinary,
} from "./mobile-harmony-driver.js";
import { IosCliAdapter, type SafeSubprocessResult } from "./mobile-hot-driver.js";

// Valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

// Minimal JPEG with SOF0 320x640 dimensions
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, // SOI
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x80, 0x01, 0x40, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01,
  0x03, 0x11, 0x01, // SOF0: height=640 (0x0280), width=320 (0x0140)
  0xff, 0xd9, // EOI
]);

const SAMPLE_AA_DUMP_FOREGROUND = `User ID #100
  Mission ID #12  mission name #[#com.example.hmos.shop:entry:EntryAbility]  lockedState #0
    AbilityRecord ID #34
      app name [com.example.hmos.shop]
      main name [EntryAbility]
      bundle name [com.example.hmos.shop]
      ability type [PAGE]
      state #FOREGROUND
  Mission ID #9   mission name #[#com.huawei.hmos.settings:entry:MainAbility]
    AbilityRecord ID #18
      bundle name [com.huawei.hmos.settings]
      state #BACKGROUND
`;

const SAMPLE_HIDUMPER_WMS = `----------------------------------WindowManagerService----------------------------------
WindowName           DisplayId Pid     WinId Type Mode Flag ZOrd Orientation [ x    y    w    h    ]
com.example.hmos.app 0         4120    42    1    1    0    100  0           [ 0    0    1260 2720 ]
Focus window: 42
`;

function makeSampleHarmonyLayout(opts: {
  buttonId?: string;
  buttonText?: string;
  inputText?: string;
  passwordFocused?: boolean;
} = {}) {
  return {
    attributes: {
      type: "root",
      bundleName: "com.example.hmos.shop",
      bounds: "[0,0][1260,2720]",
      clickable: "false",
      enabled: "true",
    },
    children: [
      {
        attributes: {
          id: opts.buttonId ?? "btn_search",
          type: "Button",
          text: opts.buttonText ?? "Search",
          description: "Search products",
          bounds: "[60,180][460,300]",
          clickable: "true",
          enabled: "true",
        },
        children: [],
      },
      {
        attributes: {
          id: "input_query",
          type: "TextInput",
          text: opts.inputText ?? "",
          description: "Query input",
          bounds: "[60,340][1200,460]",
          clickable: "true",
          enabled: "true",
          focused: "false",
        },
        children: [],
      },
      {
        attributes: {
          id: "input_password",
          type: "TextInput",
          text: "top-secret-hmos-pin",
          password: "true",
          bounds: "[60,500][1200,620]",
          clickable: "true",
          enabled: "true",
          focused: opts.passwordFocused ? "true" : "false",
        },
        children: [],
      },
      {
        attributes: {
          id: "btn_submit",
          type: "Button",
          text: "Submit",
          bounds: "[60,660][1200,780]",
          clickable: "true",
          enabled: "true",
        },
        children: [],
      },
    ],
  };
}

const AMBIENT_MOBILE_DRIVER_ENV_KEYS = [
  "NOUS_HARMONY_AGENT_SO_PATH",
  "NOUS_HARMONY_AGENT_SO_SHA256",
  "NOUS_SCRCPY_SERVER_PATH",
  "NOUS_SCRCPY_SERVER_SHA256",
  "NOUS_SCRCPY_SERVER_VERSION",
] as const;

describe("HarmonyOS / OpenHarmony HDC Driver & MobileCuaBridge Integration", () => {
  const tempDirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    savedEnv.clear();
    for (const key of AMBIENT_MOBILE_DRIVER_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
    for (const key of AMBIENT_MOBILE_DRIVER_ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    savedEnv.clear();
  });

  it("discovers hdc binary from PATH, $DEVECO_SDK_HOME, and $HOME/.harmonyos with Windows .exe support", () => {
    // 1. Direct PATH hit
    expect(
      resolveHdcBinary({
        findOnPath: () => "/usr/local/bin/hdc",
        findInDirs: () => null,
      }),
    ).toBe("/usr/local/bin/hdc");

    // 2. Fallback to $DEVECO_SDK_HOME on Linux/macOS
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-hdc-resolve-")));
    tempDirs.push(tmp);
    const sdkToolchains = join(tmp, "deveco-sdk", "default", "openharmony", "toolchains");
    mkdirSync(sdkToolchains, { recursive: true });
    const fakeSdkHdc = join(sdkToolchains, "hdc");
    writeFileSync(fakeSdkHdc, "#!/bin/sh\n", "utf8");

    expect(
      resolveHdcBinary({
        env: { DEVECO_SDK_HOME: join(tmp, "deveco-sdk") },
        platform: "linux",
        homeDir: join(tmp, "empty-home"),
        findOnPath: () => null,
      }),
    ).toBe(fakeSdkHdc);

    // 3. Fallback to $HOME/.harmonyos/command-line-tools/... with Windows .exe
    const winHome = join(tmp, "win-home");
    const winToolchains = join(
      winHome,
      ".harmonyos",
      "command-line-tools",
      "sdk",
      "default",
      "openharmony",
      "toolchains",
    );
    mkdirSync(winToolchains, { recursive: true });
    const fakeWinHdc = join(winToolchains, "hdc.exe");
    writeFileSync(fakeWinHdc, "MZ", "utf8");

    expect(
      resolveHdcBinary({
        env: {},
        platform: "win32",
        homeDir: winHome,
        findOnPath: () => null,
      }),
    ).toBe(fakeWinHdc);

    // 4. Returns null when absent everywhere
    expect(
      resolveHdcBinary({
        env: {},
        platform: "linux",
        homeDir: join(tmp, "missing-home"),
        findOnPath: () => null,
      }),
    ).toBeNull();
  });

  it("parses hdc list targets, foreground app dumps, screen size, app targets, and swipe velocity", () => {
    expect(parseHarmonyListTargets("[Empty]\n\n")).toEqual([]);
    expect(
      parseHarmonyListTargets("127.0.0.1:5555\nFMR0224912000123\nemulator-5554\n\n"),
    ).toEqual([
      { connectKey: "127.0.0.1:5555", state: "online" },
      { connectKey: "FMR0224912000123", state: "online" },
      { connectKey: "emulator-5554", state: "online" },
    ]);
    expect(
      parseHarmonyListTargets("127.0.0.1:5555\tTCP\tConnected\tlocalhost\nSER1\tUSB\tOffline\tlocalhost", false),
    ).toEqual([{ connectKey: "127.0.0.1:5555", state: "online" }]);
    expect(
      parseHarmonyListTargets("127.0.0.1:5555\tTCP\tConnected\tlocalhost\nSER1\tUSB\tOffline\tlocalhost", true),
    ).toEqual([
      { connectKey: "127.0.0.1:5555", state: "online" },
      { connectKey: "SER1", state: "offline" },
    ]);

    expect(isLikelyHarmonyEmulator("127.0.0.1:5555")).toBe(true);
    expect(isLikelyHarmonyEmulator("localhost:5555")).toBe(true);
    expect(isLikelyHarmonyEmulator("emulator-5554")).toBe(true);
    expect(isLikelyHarmonyEmulator("FMR0224912000123")).toBe(false);

    expect(parseHarmonyForegroundApp(SAMPLE_AA_DUMP_FOREGROUND)).toBe("com.example.hmos.shop");
    expect(parseHarmonyForegroundApp(SAMPLE_HIDUMPER_WMS)).toBe("com.example.hmos.app");
    expect(parseHarmonyScreenSize("activeMode: 1260x2720, refreshRate=120")).toEqual({
      width: 1260,
      height: 2720,
    });
    expect(parseHarmonyAppTarget("com.example.shop")).toEqual({
      bundleName: "com.example.shop",
      abilityName: "EntryAbility",
    });
    expect(parseHarmonyAppTarget("com.example.shop/CheckoutAbility")).toEqual({
      bundleName: "com.example.shop",
      abilityName: "CheckoutAbility",
    });
    expect(() => parseHarmonyAppTarget("com.example;rm -rf /")).toThrow();
    expect(escapeRemotePosixShellArg("hello 'world'; id")).toBe("'hello '\\''world'\\''; id'");
    expect(computeHarmonySwipeVelocity(500, 1500, 500, 500, 500)).toBe(2000);
    expect(computeHarmonySwipeVelocity(0, 0, 10, 0, 5000)).toBe(200);
    expect(computeHarmonySwipeVelocity(0, 0, 5000, 0, 50)).toBe(4000);
  });

  it("constructs safe hdc commands for all 11 actions, rejects unsafe URL schemes, and cleans up remote+local temp files unconditionally", async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const seenTempDirs: string[] = [];
    let failRecv = false;
    let screenshotBytes: Buffer = TINY_JPEG;

    const fakeRun = async (
      cmd: string,
      args: readonly string[],
    ): Promise<SafeSubprocessResult> => {
      calls.push({ cmd, args });

      if (args[0] === "-v") {
        return { exitCode: 0, stdout: "Ver: 3.1.0a\n", stderr: "" };
      }
      if (args[0] === "list" && args[1] === "targets") {
        return { exitCode: 0, stdout: "127.0.0.1:5555\nFMR0224912000999\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "param" && args[5] === "const.product.model") {
        return { exitCode: 0, stdout: args[1] === "127.0.0.1:5555" ? "Emulator\n" : "Mate 70\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "param" && args[5] === "const.product.software.version") {
        return { exitCode: 0, stdout: "5.0.0\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "hidumper" && args[5] === "RenderService") {
        return { exitCode: 0, stdout: "activeMode: 1260x2720\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "aa" && args[4] === "dump") {
        return { exitCode: 0, stdout: SAMPLE_AA_DUMP_FOREGROUND, stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "uitest" && args[4] === "dumpLayout") {
        return { exitCode: 0, stdout: `DumpLayout saved to:${args[6]}\n`, stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "snapshot_display") {
        return { exitCode: 0, stdout: "success\n", stderr: "" };
      }
      if (args[2] === "file" && args[3] === "recv") {
        const remote = args[4]!;
        const local = args[5]!;
        seenTempDirs.push(dirname(local));
        if (failRecv) {
          return { exitCode: 1, stdout: "", stderr: "recv failed" };
        }
        if (remote.endsWith(".json")) {
          writeFileSync(local, JSON.stringify(makeSampleHarmonyLayout()), "utf8");
        } else {
          writeFileSync(local, screenshotBytes);
        }
        return { exitCode: 0, stdout: "FileTransfer finish\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const adapter = new HarmonyHdcAdapter({ hdcBin: "/opt/hdc/hdc", env: {}, runSubprocess: fakeRun });
    expect(await adapter.probeAvailability()).toBe(true);

    const devices = await adapter.listDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      deviceId: "127.0.0.1:5555",
      platform: "harmony",
      kind: "emulator",
      state: "online",
      osVersion: "5.0.0",
      screenSize: { width: 1260, height: 2720 },
      foregroundApp: "com.example.hmos.shop",
      driver: "harmony_hdc",
    });
    expect(devices[1]).toMatchObject({
      deviceId: "FMR0224912000999",
      platform: "harmony",
      kind: "real",
      driver: "harmony_hdc",
    });

    // dumpLayout success -> remote rm -f & local temp dir cleaned
    calls.length = 0;
    const dumped = await adapter.dumpLayout("127.0.0.1:5555");
    expect(dumped.foregroundApp).toBe("com.example.hmos.shop");
    const dumpRemotePath = calls[0]!.args[6]!;
    expect(dumpRemotePath).toMatch(/^\/data\/local\/tmp\/nous_layout_[0-9a-f]+\.json$/);
    expect(calls.some((c) => c.args.join(" ") === `-t 127.0.0.1:5555 shell rm -f ${dumpRemotePath}`)).toBe(true);
    expect(existsSync(seenTempDirs[seenTempDirs.length - 1]!)).toBe(false);

    // dumpLayout failure -> remote rm -f & local temp dir STILL cleaned
    calls.length = 0;
    failRecv = true;
    await expect(adapter.dumpLayout("127.0.0.1:5555")).rejects.toMatchObject({
      code: "DRIVER_UNAVAILABLE",
    });
    const failedRemotePath = calls[0]!.args[6]!;
    expect(calls.some((c) => c.args.join(" ") === `-t 127.0.0.1:5555 shell rm -f ${failedRemotePath}`)).toBe(true);
    expect(existsSync(seenTempDirs[seenTempDirs.length - 1]!)).toBe(false);
    failRecv = false;

    // screenshot success + > 4 MiB rejection + cleanup
    calls.length = 0;
    const shot = await adapter.screenshot("127.0.0.1:5555", { format: "jpeg" });
    expect(shot.mimeType).toBe("image/jpeg");
    expect(shot.data.equals(TINY_JPEG)).toBe(true);
    const shotRemotePath = calls[0]!.args[5]!;
    expect(calls.some((c) => c.args.join(" ") === `-t 127.0.0.1:5555 shell rm -f ${shotRemotePath}`)).toBe(true);
    expect(existsSync(seenTempDirs[seenTempDirs.length - 1]!)).toBe(false);

    screenshotBytes = Buffer.alloc(MOBILE_HARMONY_MAX_SCREENSHOT_BYTES + 1, 0xaa);
    await expect(adapter.screenshot("127.0.0.1:5555")).rejects.toMatchObject({
      code: "DRIVER_UNAVAILABLE",
    });
    expect(existsSync(seenTempDirs[seenTempDirs.length - 1]!)).toBe(false);
    screenshotBytes = TINY_PNG;

    // All 11 actions command construction
    calls.length = 0;
    await adapter.executeAction("127.0.0.1:5555", { action: "tap", x: 100.4, y: 200.6 });
    await adapter.executeAction("127.0.0.1:5555", { action: "double_tap", x: 120, y: 220 });
    await adapter.executeAction("127.0.0.1:5555", { action: "long_press", x: 140, y: 240 });
    await adapter.executeAction("127.0.0.1:5555", {
      action: "swipe",
      x: 500,
      y: 1500,
      endX: 500,
      endY: 500,
      durationMs: 500,
    });
    await adapter.executeAction("127.0.0.1:5555", {
      action: "type_text",
      x: 200,
      y: 400,
      text: "hello world; id",
    });
    await adapter.executeAction("127.0.0.1:5555", { action: "back" });
    await adapter.executeAction("127.0.0.1:5555", { action: "home" });
    for (const key of [
      "enter",
      "return",
      "backspace",
      "delete",
      "tab",
      "escape",
      "home",
      "back",
      "up",
      "down",
      "left",
      "right",
    ]) {
      await adapter.executeAction("127.0.0.1:5555", { action: "press_key", key });
    }
    await adapter.executeAction("127.0.0.1:5555", { action: "launch_app", appId: "com.example.shop" });
    await adapter.executeAction("127.0.0.1:5555", {
      action: "launch_app",
      appId: "com.example.shop/DetailAbility",
    });
    await adapter.executeAction("127.0.0.1:5555", { action: "stop_app", appId: "com.example.shop" });
    await adapter.executeAction("127.0.0.1:5555", {
      action: "open_url",
      url: "https://example.com/search?a=1&b=2",
    });

    const joined = calls.map((c) => c.args.join(" "));
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput click 100 201");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput doubleClick 120 220");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput longClick 140 240");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput swipe 500 1500 500 500 2000");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput inputText 200 400 'hello world; id'");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput keyEvent Back");
    expect(joined).toContain("-t 127.0.0.1:5555 shell uitest uiInput keyEvent Home");
    expect(joined).toContain(
      `-t 127.0.0.1:5555 shell uitest uiInput keyEvent ${HARMONY_UITEST_KEY_EVENTS.enter}`,
    );
    expect(joined).toContain(
      `-t 127.0.0.1:5555 shell uitest uiInput keyEvent ${HARMONY_UITEST_KEY_EVENTS.backspace}`,
    );
    expect(joined).toContain(
      `-t 127.0.0.1:5555 shell uitest uiInput keyEvent ${HARMONY_UITEST_KEY_EVENTS.up}`,
    );
    expect(joined).toContain(
      "-t 127.0.0.1:5555 shell aa start -b com.example.shop -a EntryAbility",
    );
    expect(joined).toContain(
      "-t 127.0.0.1:5555 shell aa start -b com.example.shop -a DetailAbility",
    );
    expect(joined).toContain("-t 127.0.0.1:5555 shell aa force-stop com.example.shop");
    expect(joined).toContain(
      "-t 127.0.0.1:5555 shell aa start -A ohos.want.action.viewData -U 'https://example.com/search?a=1&b=2'",
    );

    // Unsafe URL schemes rejected fail-closed
    for (const badUrl of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi"]) {
      await expect(
        adapter.executeAction("127.0.0.1:5555", { action: "open_url", url: badUrl }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_ACTION" });
    }
  });

  it("wires HarmonyHdcAdapter end-to-end through MobileCuaBridge (capabilities, devices, snapshot, screenshot, act, script, flow compile/run/heal, stream real-ack, allowRealDevices & PASSWORD_FIELD_BLOCKED)", async () => {
    let fgApp = "com.example.hmos.shop";
    let buttonId = "btn_search";
    let inputText = "";
    const executedShells: string[] = [];

    const fakeRun = async (
      _cmd: string,
      args: readonly string[],
    ): Promise<SafeSubprocessResult> => {
      if (args[0] === "-v") return { exitCode: 0, stdout: "Ver: 3.1.0\n", stderr: "" };
      if (args[0] === "list" && args[1] === "targets") {
        return { exitCode: 0, stdout: "127.0.0.1:5555\nREAL_HMOS_001\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "param" && args[5] === "const.product.model") {
        return { exitCode: 0, stdout: args[1] === "127.0.0.1:5555" ? "HMOS-Emu\n" : "Pura 70\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "param") {
        return { exitCode: 0, stdout: "5.0.0\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "hidumper" && args[5] === "RenderService") {
        return { exitCode: 0, stdout: "activeMode: 1260x2720\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "aa" && args[4] === "dump") {
        return {
          exitCode: 0,
          stdout: `AbilityRecord ID #1\n  bundle name [${fgApp}]\n  state #FOREGROUND\n`,
          stderr: "",
        };
      }
      if (args[2] === "shell" && args[3] === "uitest" && args[4] === "dumpLayout") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "snapshot_display") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      if (args[2] === "file" && args[3] === "recv") {
        const remote = args[4]!;
        const local = args[5]!;
        if (remote.endsWith(".json")) {
          writeFileSync(
            local,
            JSON.stringify(makeSampleHarmonyLayout({ buttonId, inputText })),
            "utf8",
          );
        } else {
          writeFileSync(local, TINY_JPEG);
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      if (args[2] === "shell" && args[3] === "uitest" && args[4] === "uiInput") {
        executedShells.push(args.slice(3).join(" "));
        if (args[5] === "inputText" && args[8]) {
          inputText = args[8].replace(/^'|'$/g, "");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const harmonyHdc = new HarmonyHdcAdapter({ hdcBin: "/opt/hdc/hdc", env: {}, runSubprocess: fakeRun });
    const adbWire = {
      ping: vi.fn(async () => false),
      listDevices: vi.fn(async () => []),
    } as unknown as AdbWireClient;
    const iosCli = new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null });

    const bridge = new MobileCuaBridge({
      adbWire,
      iosCli,
      harmonyHdc,
      policy: {
        enabled: true,
        protectedDevices: [{ deviceId: "REAL_HMOS_001", action: "deny" }],
      },
    });

    try {
      // 1. Capabilities
      const caps = await bridge.capabilities();
      expect(caps).toMatchObject({
        available: true,
        androidAvailable: false,
        iosAvailable: false,
        harmonyAvailable: true,
        hdcAvailable: true,
      });

      // 2. Devices filtered by platform=harmony
      const devs = await bridge.devices({ platform: "harmony" });
      expect(devs.devices).toHaveLength(2);
      expect(devs.devices.map((d) => [d.deviceId, d.kind, d.driver])).toEqual([
        ["127.0.0.1:5555", "emulator", "harmony_hdc"],
        ["REAL_HMOS_001", "real", "harmony_hdc"],
      ]);

      // 3. Protected device guard blocks protected HarmonyOS phone with DEVICE_PROTECTED
      await expect(bridge.snapshot({ deviceId: "REAL_HMOS_001" })).rejects.toMatchObject({
        code: "DEVICE_PROTECTED",
      });

      // 4. Snapshot + password redaction
      const snap = await bridge.snapshot({ deviceId: "127.0.0.1:5555" });
      expect(snap.platform).toBe("harmony");
      expect(snap.driverUsed).toBe("harmony_hdc");
      expect(snap.redactedPasswordCount).toBe(1);
      const pwdNode = snap.tree.find((n) => n.resourceId === "input_password");
      expect(pwdNode?.isPassword).toBe(true);
      expect(pwdNode?.text).toBe(MOBILE_CUA_PASSWORD_REDACTED);

      // 5. Screenshot
      const shot = await bridge.screenshot({ deviceId: "127.0.0.1:5555", format: "jpeg" });
      expect(shot.platform).toBe("harmony");
      expect(shot.driverUsed).toBe("harmony_hdc");
      expect(shot.mimeType).toBe("image/jpeg");
      expect(shot.imageSizePx).toEqual({ width: 320, height: 640 });

      // 6. PASSWORD_FIELD_BLOCKED on HarmonyOS password input
      await expect(
        bridge.action({
          deviceId: "127.0.0.1:5555",
          action: "type_text",
          target: pwdNode!.ref,
          snapshotId: snap.snapshotId,
          text: "never-type-this",
        }),
      ).rejects.toMatchObject({ code: "PASSWORD_FIELD_BLOCKED" });

      // 7. Actions & Trajectory recording -> Compile Flow -> Run Flow -> Drift (needs_heal) -> Heal & Replay
      const searchBtn = snap.tree.find((n) => n.resourceId === "btn_search")!;
      const queryInput = snap.tree.find((n) => n.resourceId === "input_query")!;
      await bridge.action({
        deviceId: "127.0.0.1:5555",
        action: "tap",
        target: searchBtn.ref,
        snapshotId: snap.snapshotId,
      });
      await bridge.action({
        deviceId: "127.0.0.1:5555",
        action: "type_text",
        target: queryInput.ref,
        snapshotId: snap.snapshotId,
        text: "harmony-query",
      });
      expect(executedShells).toContain("uitest uiInput click 260 240");
      expect(executedShells).toContain("uitest uiInput inputText 630 400 'harmony-query'");

      const compiled = await bridge.compileFlow({
        deviceId: "127.0.0.1:5555",
        slug: "hmos-search",
        title: "Harmony Search Flow",
      });
      expect(compiled.platform).toBe("harmony");
      expect(compiled.steps.length).toBeGreaterThanOrEqual(2);

      // Run compiled flow cleanly
      const runOk = await bridge.runFlow({
        deviceId: "127.0.0.1:5555",
        flow: compiled,
        inputs: Object.fromEntries(compiled.inputs.map((f) => [f.key, "mate-70"])),
        finalObserve: "none",
      });
      expect(runOk.status).toBe("completed");
      expect(runOk.platform).toBe("harmony");

      // Simulate UI drift: rename btn_search -> btn_search_v2 and strip point fallback so step 0 drifts
      buttonId = "btn_search_v2";
      const driftedFlow: MobileCuaFlow = {
        ...compiled,
        steps: compiled.steps.map((s, idx) =>
          idx === 0
            ? {
                ...s,
                locators: [{ strategy: "resource_id" as const, resourceId: "btn_search" }],
                timeoutMs: 120,
              }
            : s,
        ),
      };
      const needsHeal = await bridge.runFlow({
        deviceId: "127.0.0.1:5555",
        flow: driftedFlow,
        inputs: Object.fromEntries(compiled.inputs.map((f) => [f.key, "mate-70"])),
        finalObserve: "none",
      });
      expect(needsHeal.status).toBe("needs_heal");
      expect(needsHeal.healContext?.failedStepIndex).toBe(0);
      expect(needsHeal.healContext?.recoverySnapshot?.platform).toBe("harmony");

      // Heal step 0 locator -> replay succeeds
      const healedFlow: MobileCuaFlow = {
        ...driftedFlow,
        version: 2,
        steps: driftedFlow.steps.map((s, idx) =>
          idx === 0
            ? {
                ...s,
                locators: [{ strategy: "resource_id" as const, resourceId: "btn_search_v2" }],
              }
            : s,
        ),
      };
      const healedRun = await bridge.runFlow({
        deviceId: "127.0.0.1:5555",
        flow: healedFlow,
        inputs: Object.fromEntries(compiled.inputs.map((f) => [f.key, "mate-70"])),
        finalObserve: "none",
      });
      expect(healedRun.status).toBe("completed");

      // 8. Code-Mode script on HarmonyOS
      const scriptRes = await bridge.script({
        deviceId: "127.0.0.1:5555",
        script: `
          const snap = await dev.snapshot();
          await dev.tapMatch({ resourceId: "btn_submit" });
          await dev.back();
          return { platform: snap.platform, count: snap.nodeCount };
        `,
        finalObserve: "none",
      });
      expect(scriptRes.platform).toBe("harmony");
      expect(scriptRes.stateSummary.driverUsed).toBe("harmony_hdc");
      expect(scriptRes.result).toEqual({ platform: "harmony", count: 4 });

      // 9. Strict real-ack live stream + password-manager foreground cutoff
      const frames: number[] = [];
      let closedReason: string | null = null;
      await bridge.startStream(
        { streamId: "hmos-stream-1", deviceId: "127.0.0.1:5555", maxFps: 15, format: "jpeg" },
        {
          onFrame: (frame) => frames.push(frame.seq),
          onClosed: (ev) => {
            closedReason = ev.reason;
          },
        },
      );
      expect(frames).toEqual([1]);
      // Wait briefly without ack -> MUST NOT emit frame 2
      await new Promise((r) => setTimeout(r, 80));
      expect(frames).toEqual([1]);

      // Real ack(1) -> emits frame 2
      expect(bridge.ackStream("hmos-stream-1", 1)).toBe(true);
      await vi.waitFor(() => expect(frames).toEqual([1, 2]), { timeout: 2_000 });

      // Foreground switches to password manager -> ack(2) terminates stream with app_denylisted
      fgApp = "com.x8bit.bitwarden";
      expect(bridge.ackStream("hmos-stream-1", 2)).toBe(true);
      await vi.waitFor(() => expect(closedReason).toBe("app_denylisted"), { timeout: 2_000 });
      expect(frames).toEqual([1, 2]);
    } finally {
      await bridge.dispose();
    }
  });

  it("fixes HarmonyOS 4-bug cluster: snapshot_display .jpeg + exit-0 [Fail] guard + uitest screenCap fallback, 1080x2406 layout screenSize override, interactiveOnly home-screen icons & label aggregation, and foregroundApp accuracy", async () => {
    // 1. Bug (d): aa dump -a mission/ability + sceneboard chrome priority & strict WMS WinId column matching
    const aaWithSceneboardFirst = `User ID #100
  Mission ID #1  mission name #[#com.ohos.sceneboard:entry:MainAbility]
    AbilityRecord ID #10
      bundle name [com.ohos.sceneboard]
      state #FOREGROUND
  Mission ID #42  mission name #[#com.example.shop:entry:EntryAbility]
    AbilityRecord ID #99
      state #FOREGROUND
`;
    expect(parseHarmonyForegroundApp(aaWithSceneboardFirst)).toBe("com.example.shop");

    // WMS row where PID happens to equal Focus window ID (42) must NOT match wrong row; only WinId column matches!
    const wmsAmbiguousPid = `----------------------------------WindowManagerService----------------------------------
WindowName                 DisplayId Pid   WinId Type Mode Flag ZOrd Orientation [ x  y  w    h    ]
com.ohos.sceneboard0       0         42    7     1    1    0    100  0           [ 0  0  1080 2406 ]
com.example.realapp0       0         8890  42    1    1    0    101  0           [ 0  0  1080 2406 ]
Focus window: 42
`;
    expect(parseHarmonyForegroundApp(wmsAmbiguousPid)).toBe("com.example.realapp0");

    // 2. Bug (a): snapshot_display defaults to .jpeg, catches exit-0 `[Fail]` (NO raw ENOENT!),
    //    and falls back cleanly to `uitest screenCap -p` `.png`.
    const shotCmds: string[][] = [];
    let failSnapshotDisplayWithExit0 = true;
    let failUitestScreenCapWithExit0 = false;
    const adapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      env: {},
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        shotCmds.push([...args]);
        if (args[2] === "shell" && args[3] === "snapshot_display") {
          if (failSnapshotDisplayWithExit0) {
            return { exitCode: 0, stdout: "[Fail] snapshot_display unsupported format\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "write to file success\n", stderr: "" };
        }
        if (args[2] === "shell" && args[3] === "uitest" && args[4] === "screenCap") {
          if (failUitestScreenCapWithExit0) {
            return { exitCode: 0, stdout: "error: screenCap failed\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "ScreenCap saved\n", stderr: "" };
        }
        if (args[2] === "file" && args[3] === "recv") {
          const remote = args[4]!;
          const local = args[5]!;
          if (remote.endsWith(".png") && !failUitestScreenCapWithExit0) {
            writeFileSync(local, TINY_PNG);
            return { exitCode: 0, stdout: "FileTransfer finish\n", stderr: "" };
          }
          if (remote.endsWith(".jpeg") && !failSnapshotDisplayWithExit0) {
            writeFileSync(local, TINY_JPEG);
            return { exitCode: 0, stdout: "FileTransfer finish\n", stderr: "" };
          }
          // Simulates hdc file recv returning exit 0 with [Fail] and NOT writing local file
          return { exitCode: 0, stdout: "[Fail]Error opening file: no such file or directory\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    // Even when caller requests protocol default format: "png", snapshot_display uses .jpeg first
    // and falls back to uitest screenCap .png on exit-0 [Fail]
    const fallbackShot = await adapter.screenshot("10.0.1.8:39001", { format: "png" });
    expect(fallbackShot.mimeType).toBe("image/png");
    expect(shotCmds[0]).toEqual(
      expect.arrayContaining(["snapshot_display", "-f", expect.stringMatching(/\.jpeg$/)]),
    );
    expect(shotCmds.some((a) => a.includes("screenCap") && a.some((x) => x.endsWith(".png")))).toBe(true);

    // When BOTH fail with exitCode 0 and missing local file, throws structured MobileCuaError (ZERO raw ENOENT!)
    failUitestScreenCapWithExit0 = true;
    await expect(adapter.screenshot("10.0.1.8:39001", { format: "png" })).rejects.toMatchObject({
      name: "MobileCuaError",
      code: "DRIVER_UNAVAILABLE",
    });

    // 3. Bug (b) + (c) + (d): Layout root `1080x2406` overrides `RenderService activeMode: 720x1604`,
    //    `interactiveOnly: true` preserves deeply nested labeled home-screen icons (`GridItem` + descendant `Text`),
    //    and layout `WindowScene` bundleName overrides `com.ohos.sceneboard` from `aa dump -a`!
    const deepHomeLayout = {
      attributes: {
        type: "root",
        bounds: "[0,0][1080,2406]",
        bundleName: "com.ohos.sceneboard",
      },
      children: [
        {
          attributes: {
            type: "WindowScene",
            bounds: "[0,0][1080,2406]",
            bundleName: "com.example.hmos.launcherapp",
          },
          children: [
            (() => {
              let inner: Record<string, unknown> = {
                attributes: {
                  type: "GridItem",
                  id: "icon_weather",
                  bounds: "[100,200][300,400]",
                  clickable: "true",
                  enabled: "true",
                },
                children: [
                  {
                    attributes: { type: "Column", bounds: "[100,200][300,400]" },
                    children: [
                      { attributes: { type: "Image", bounds: "[120,210][280,350]" }, children: [] },
                      {
                        attributes: { type: "Text", text: "Weather", bounds: "[120,355][280,395]" },
                        children: [],
                      },
                    ],
                  },
                ],
              };
              for (let i = 0; i < 14; i++) {
                inner = {
                  attributes: { type: i % 2 === 0 ? "Column" : "Stack", bounds: "[0,0][1080,2406]" },
                  children: [inner],
                };
              }
              return inner;
            })(),
            {
              attributes: {
                type: "BubbleTextView",
                id: "icon_camera",
                text: "Camera",
                longClickable: "true",
                bounds: "[400,200][600,400]",
              },
              children: [],
            },
          ],
        },
      ],
    };

    const bridgeAdapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      env: {},
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        if (args[0] === "list" && args[1] === "targets") {
          return { exitCode: 0, stdout: "10.0.1.8:39001\n", stderr: "" };
        }
        if (args[2] === "shell" && args[3] === "hidumper" && args[5] === "RenderService") {
          return { exitCode: 0, stdout: "activeMode: 720x1604\n", stderr: "" };
        }
        if (args[2] === "shell" && args[3] === "aa" && args[4] === "dump") {
          return {
            exitCode: 0,
            stdout: "Mission ID #1\nAbilityRecord ID #1\nbundle name [com.ohos.sceneboard]\nstate #FOREGROUND\n",
            stderr: "",
          };
        }
        if (args[2] === "shell" && args[3] === "uitest" && args[4] === "dumpLayout") {
          return { exitCode: 0, stdout: "DumpLayout ok\n", stderr: "" };
        }
        if (args[2] === "file" && args[3] === "recv") {
          writeFileSync(args[5]!, JSON.stringify(deepHomeLayout), "utf8");
          return { exitCode: 0, stdout: "FileTransfer finish\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowRealDevices: true,
        deviceRules: [
          {
            id: "harmony-cloud",
            match: { platform: "harmony", kind: "real", transport: "tcp", cidr: "10.0.0.0/16" },
            readDecision: "allow_l1",
            writeDecision: "allow_l1",
          },
        ],
      },
      adbWire: new AdbWireClient({ host: "127.0.0.1", port: 5037 }),
      iosCli: new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null }),
      harmonyHdc: bridgeAdapter,
    });

    const snap = await bridge.snapshot({
      deviceId: "10.0.1.8:39001",
      interactiveOnly: true,
      maxDepth: 12,
    });
    expect(snap.screenSize).toEqual({ width: 1080, height: 2406 });
    expect(snap.foregroundApp).toBe("com.example.hmos.launcherapp");
    const texts = snap.tree.map((n) => n.text);
    expect(texts).toContain("Weather");
    expect(texts).toContain("Camera");

    await bridge.dispose();
  });

  it("uses HarmonyUitestDaemonClient.captureLayout() fast path in dumpLayout() with transparent fallback to hdc shell uitest dumpLayout", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-hmos-fast-layout-")));
    tempDirs.push(tmp);
    const agentPath = join(tmp, "agent.so");
    writeFileSync(agentPath, "agent-so");

    const fastLayout = makeSampleHarmonyLayout({ buttonText: "FastDaemonBtn" });
    const daemonCaptureMock = vi.fn(async () => fastLayout);
    const fakeDaemon = {
      isEnabled: () => true,
      captureLayout: daemonCaptureMock,
      dispose: async () => undefined,
    } as unknown as import("./mobile-harmony-driver.js").HarmonyUitestDaemonClient;

    const hdcCalls: string[][] = [];
    const adapter = new HarmonyHdcAdapter({
      hdcBin: "/opt/hdc/hdc",
      daemonClient: fakeDaemon,
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        hdcCalls.push([...args]);
        if (args[2] === "shell" && args[3] === "uitest" && args[4] === "dumpLayout") {
          return { exitCode: 0, stdout: "DumpLayout ok\n", stderr: "" };
        }
        if (args[2] === "file" && args[3] === "recv") {
          writeFileSync(
            args[5]!,
            JSON.stringify(makeSampleHarmonyLayout({ buttonText: "FallbackHdcBtn" })),
            "utf8",
          );
          return { exitCode: 0, stdout: "FileTransfer finish\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    // 1. Fast path succeeds -> zero hdc shell uitest dumpLayout / file recv calls!
    const fastRes = await adapter.dumpLayout("HMOS-FAST");
    expect(daemonCaptureMock).toHaveBeenCalledTimes(1);
    expect(hdcCalls).toHaveLength(0);
    expect(fastRes.foregroundApp).toBe("com.example.hmos.shop");
    expect(fastRes.screenSize).toEqual({ width: 1260, height: 2720 });
    expect(JSON.stringify(fastRes.layout)).toContain("FastDaemonBtn");

    // 2. Daemon throws -> transparent zero-regression fallback to `hdc shell uitest dumpLayout` + `hdc file recv`
    daemonCaptureMock.mockRejectedValueOnce(new Error("daemon disconnected"));
    const fbRes = await adapter.dumpLayout("HMOS-FAST");
    expect(daemonCaptureMock).toHaveBeenCalledTimes(2);
    expect(hdcCalls.some((a) => a.includes("dumpLayout"))).toBe(true);
    expect(hdcCalls.some((a) => a.includes("recv"))).toBe(true);
    expect(fbRes.foregroundApp).toBe("com.example.hmos.shop");
    expect(JSON.stringify(fbRes.layout)).toContain("FallbackHdcBtn");
  });
});
