import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileCuaPolicySchema, type MobileCuaDeviceInfo } from "@nous/protocol";
import {
  AdbWireClient,
  AndroidScrcpyHotDriver,
  SCRCPY_CONTROL_MSG_TYPE,
} from "./mobile-adb-wire.js";
import { DefaultMobileCuaDriverBackend, MobileCuaBridge } from "./mobile-cua.js";
import { HarmonyHdcAdapter } from "./mobile-harmony-driver.js";
import { IosCliAdapter } from "./mobile-hot-driver.js";

function makeAndroidDevice(overrides: Partial<MobileCuaDeviceInfo> = {}): MobileCuaDeviceInfo {
  return {
    deviceId: "R5CT00099",
    name: "Pixel Test",
    platform: "android",
    kind: "emulator",
    transport: "emulator",
    state: "online",
    driver: "adb_wire",
    screenSize: { width: 1440, height: 3120 },
    ...overrides,
  };
}

describe("DefaultMobileCuaDriverBackend AndroidScrcpyHotDriver Wiring", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startMockScrcpyServer(): Promise<{ port: number; received: Buffer[] }> {
    const received: Buffer[] = [];
    const server = createServer((socket: Socket) => {
      socket.write(Buffer.from([0x00]));
      socket.on("data", (chunk) => received.push(chunk));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock scrcpy server");
    return { port: addr.port, received };
  }

  it("caches per-serial AndroidScrcpyHotDriver, routes all 8 supported actions with known screenSize, skips app/url actions, and disposes cleanly", async () => {
    const mockSrv = await startMockScrcpyServer();
    const adbShellCalls: string[] = [];
    const adbWire = {
      ping: vi.fn(async () => true),
      listDevices: vi.fn(async () => [
        {
          deviceId: "R5CT00099",
          state: "online" as const,
          kind: "emulator" as const,
          name: "Pixel Test",
        },
      ]),
      shell: vi.fn(async (_serial: string, cmd: string) => {
        adbShellCalls.push(cmd);
        if (cmd === "wm size") return "Physical size: 1440x3120\n";
        return "";
      }),
    } as unknown as AdbWireClient;

    const device = makeAndroidDevice({ screenSize: { width: 1440, height: 3120 } });

    const preConnected = new AndroidScrcpyHotDriver({
      serial: device.deviceId,
      host: "127.0.0.1",
      screenSize: { width: 1080, height: 2400 },
    });
    await preConnected.connectToForwardedPort(mockSrv.port);
    const setSizeSpy = vi.spyOn(preConnected, "setScreenSize");
    const preDisposeSpy = vi.spyOn(preConnected, "dispose");

    const factorySpy = vi.fn(() => preConnected);
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: device.deviceId, platform: "android", allowWrite: true }],
      },
      adbWire,
      iosCli: new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null }),
      harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null, agentSoPath: null }),
      createScrcpyDriver: factorySpy,
    });

    // Execute all 8 scrcpy-supported actions -> cached single driver instance + driverUsed="android_scrcpy"
    expect(
      await bridge.action({
        deviceId: device.deviceId,
        action: "tap",
        point: { x: 200, y: 400, space: "image_px" },
      }),
    ).toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(
      await bridge.action({
        deviceId: device.deviceId,
        action: "double_tap",
        point: { x: 200, y: 400, space: "image_px" },
      }),
    ).toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(
      await bridge.action({
        deviceId: device.deviceId,
        action: "long_press",
        point: { x: 200, y: 400, space: "image_px" },
        durationMs: 200,
      }),
    ).toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(
      await bridge.action({
        deviceId: device.deviceId,
        action: "swipe",
        point: { x: 100, y: 500, space: "image_px" },
        endPoint: { x: 100, y: 100, space: "image_px" },
        durationMs: 80,
      }),
    ).toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(await bridge.action({ deviceId: device.deviceId, action: "type_text", text: "hello" }))
      .toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(await bridge.action({ deviceId: device.deviceId, action: "press_key", key: "enter" }))
      .toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(await bridge.action({ deviceId: device.deviceId, action: "back" }))
      .toMatchObject({ ok: true, driverUsed: "android_scrcpy" });
    expect(await bridge.action({ deviceId: device.deviceId, action: "home" }))
      .toMatchObject({ ok: true, driverUsed: "android_scrcpy" });

    // Only ONE AndroidScrcpyHotDriver instantiated for this serial (cached!)
    expect(factorySpy).toHaveBeenCalledTimes(1);
    // Learned wm size (1440x3120) propagated to scrcpy driver
    expect(setSizeSpy).toHaveBeenCalledWith(1440, 3120);

    // Wait briefly for TCP frames to flush and verify scrcpy binary frames used 1440x3120
    await new Promise((r) => setTimeout(r, 30));
    const allBytes = Buffer.concat(mockSrv.received);
    expect(allBytes.byteLength).toBeGreaterThan(0);
    expect(allBytes.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT);
    expect(allBytes.readUInt16BE(18)).toBe(1440);
    expect(allBytes.readUInt16BE(20)).toBe(3120);

    // Unsupported scrcpy actions (`launch_app`, `stop_app`, `open_url`) bypass scrcpy -> `adb_wire`
    expect(
      await bridge.action({ deviceId: device.deviceId, action: "launch_app", appId: "com.example.demo" }),
    ).toMatchObject({ ok: true, driverUsed: "adb_wire" });
    expect(
      await bridge.action({ deviceId: device.deviceId, action: "stop_app", appId: "com.example.demo" }),
    ).toMatchObject({ ok: true, driverUsed: "adb_wire" });
    expect(
      await bridge.action({ deviceId: device.deviceId, action: "open_url", url: "https://example.com" }),
    ).toMatchObject({ ok: true, driverUsed: "adb_wire" });

    expect(adbShellCalls.some((c) => c.includes("monkey -p 'com.example.demo'"))).toBe(true);
    expect(adbShellCalls.some((c) => c.includes("am force-stop 'com.example.demo'"))).toBe(true);
    expect(adbShellCalls.some((c) => c.includes("am start -a android.intent.action.VIEW"))).toBe(true);

    // Disposing bridge disposes cached scrcpy drivers cleanly
    await bridge.dispose();
    expect(preDisposeSpy).toHaveBeenCalledTimes(1);
    expect(preConnected.isConnected()).toBe(false);
  });

  it("transparently falls back to adb_wire when scrcpy fails or NOUS_SCRCPY_SERVER_PATH is unset, and respects android_hot_http precedence", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nous-scrcpy-wiring-")));
    tempDirs.push(tmp);
    const jarPath = join(tmp, "scrcpy-server.jar");
    writeFileSync(jarPath, "fake-jar");

    const adbShellCalls: string[] = [];
    const adbWire = {
      ping: vi.fn(async () => true),
      listDevices: vi.fn(async () => []),
      shell: vi.fn(async (_serial: string, cmd: string) => {
        adbShellCalls.push(cmd);
        return "";
      }),
    } as unknown as AdbWireClient;

    // 1. Failing scrcpy driver -> transparent fallback to `adb_wire`
    const failingScrcpy = new AndroidScrcpyHotDriver({
      serial: "SER-FALLBACK",
      scrcpyServerPath: jarPath,
      adbBin: "/usr/bin/adb",
      runSubprocess: async () => ({ exitCode: 1, stdout: "", stderr: "adb push failed" }),
    });

    const backendWithFailingScrcpy = new DefaultMobileCuaDriverBackend(
      () => MobileCuaPolicySchema.parse({ enabled: true, mode: "allowlist_only" }),
      {
        adbWire,
        iosCli: new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null }),
        harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null, agentSoPath: null }),
        createScrcpyDriver: () => failingScrcpy,
      },
    );

    const dev = makeAndroidDevice({ deviceId: "SER-FALLBACK" });
    const fbRes = await backendWithFailingScrcpy.executeAction({
      device: dev,
      action: "tap",
      x: 123,
      y: 456,
    });
    expect(fbRes).toEqual({ driverUsed: "adb_wire" });
    expect(adbShellCalls).toContain("input tap 123 456");
    await backendWithFailingScrcpy.dispose();

    // 2. Unset NOUS_SCRCPY_SERVER_PATH -> goes straight to `adb_wire` with zero scrcpy overhead
    adbShellCalls.length = 0;
    const backendNoScrcpy = new DefaultMobileCuaDriverBackend(
      () => MobileCuaPolicySchema.parse({ enabled: true, mode: "allowlist_only" }),
      {
        adbWire,
        iosCli: new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null }),
        harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null, agentSoPath: null }),
        env: {},
      },
    );
    const plainRes = await backendNoScrcpy.executeAction({
      device: makeAndroidDevice({ deviceId: "SER-PLAIN" }),
      action: "home",
    });
    expect(plainRes).toEqual({ driverUsed: "adb_wire" });
    expect(adbShellCalls).toContain("input keyevent 3");
    await backendNoScrcpy.dispose();

    // 3. `android_hot_http` takes precedence over scrcpy when configured
    const scrcpyFactory = vi.fn(() => failingScrcpy);
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;

    const backendHotHttp = new DefaultMobileCuaDriverBackend(
      () =>
        MobileCuaPolicySchema.parse({
          enabled: true,
          mode: "allowlist_only",
          hotDriverUrls: { "SER-HOT": "http://127.0.0.1:18888" },
        }),
      {
        adbWire,
        iosCli: new IosCliAdapter({ platform: "linux", xcrunBin: null, idbBin: null }),
        harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null, agentSoPath: null }),
        fetchImpl: fetchMock,
        createScrcpyDriver: scrcpyFactory,
      },
    );
    const hotRes = await backendHotHttp.executeAction({
      device: makeAndroidDevice({ deviceId: "SER-HOT", driver: "android_hot_http" }),
      action: "tap",
      x: 50,
      y: 60,
    });
    expect(hotRes).toEqual({ driverUsed: "android_hot_http" });
    expect(scrcpyFactory).not.toHaveBeenCalled();
    await backendHotHttp.dispose();
  });
});
