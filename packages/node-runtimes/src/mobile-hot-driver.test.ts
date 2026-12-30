import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AndroidHotHttpClient,
  assertLoopbackMobileDriverUrl,
  assertSafeMobileOpenUrl,
  buildMobileSubprocessEnv,
  IosCliAdapter,
  WdaHttpClient,
  type SafeSubprocessResult,
} from "./mobile-hot-driver.js";
import { DefaultMobileCuaDriverBackend, MobileCuaBridge } from "./mobile-cua.js";
import { MobileCuaPolicySchema } from "@nous/protocol";

describe("Mobile Loopback Hot Drivers (SSRF Guard + WDA HTTP + Android Hot HTTP)", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startHttpMock(
    handler: (
      req: { method: string; url: string; body: Record<string, unknown> },
      reply: (status: number, payload: unknown) => void,
    ) => void,
  ): Promise<string> {
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            body = {};
          }
        }
        handler(
          { method: req.method ?? "GET", url: req.url ?? "/", body },
          (status, payload) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(payload));
          },
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind HTTP mock");
    return `http://127.0.0.1:${addr.port}`;
  }

  it("blocks non-loopback, credentialed, and non-http(s) hot driver URLs (SSRF guard) and unsafe open_url schemes", () => {
    expect(assertLoopbackMobileDriverUrl("http://127.0.0.1:8100").hostname).toBe("127.0.0.1");
    expect(assertLoopbackMobileDriverUrl("http://localhost:8100").hostname).toBe("localhost");
    expect(assertLoopbackMobileDriverUrl("http://[::1]:8100").hostname).toBe("[::1]");

    expect(() => assertLoopbackMobileDriverUrl("http://169.254.169.254/latest")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => assertLoopbackMobileDriverUrl("http://192.168.1.10:8100")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => assertLoopbackMobileDriverUrl("https://evil.example.com:8100")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => assertLoopbackMobileDriverUrl("http://user:pass@127.0.0.1:8100")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );
    expect(() => assertLoopbackMobileDriverUrl("file:///etc/passwd")).toThrow(
      /INSECURE_DRIVER_URL_BLOCKED/,
    );

    expect(assertSafeMobileOpenUrl("https://example.com/path")).toBe("https://example.com/path");
    expect(assertSafeMobileOpenUrl("myapp://open/item/42")).toBe("myapp://open/item/42");
    expect(() => assertSafeMobileOpenUrl("file:///etc/passwd")).toThrow(/UNSUPPORTED_ACTION/);
    expect(() => assertSafeMobileOpenUrl("javascript:alert(1)")).toThrow(/UNSUPPORTED_ACTION/);
    expect(() => assertSafeMobileOpenUrl("data:text/html,<h1>x</h1>")).toThrow(
      /UNSUPPORTED_ACTION/,
    );
  });

  it("drives loopback WDA HTTP endpoints with session caching and automatic 404 session recovery", async () => {
    let sessionSeq = 0;
    let activeSession = "";
    let expiredOnce = false;
    const calls: string[] = [];

    const baseUrl = await startHttpMock((req, reply) => {
      calls.push(`${req.method} ${req.url}`);
      if (req.url === "/status") {
        return reply(200, { value: { ready: true, os: { version: "18.1" }, device: "iPhone 16" } });
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionSeq += 1;
        activeSession = `wda-sess-${sessionSeq}`;
        return reply(200, { sessionId: activeSession, value: { sessionId: activeSession } });
      }
      if (req.url === "/source") {
        return reply(200, { value: "<XCUIElementTypeButton name='ok' label='OK' />" });
      }
      if (req.url === "/screenshot") {
        return reply(200, { value: Buffer.from("pngdata").toString("base64") });
      }
      if (req.url === "/wda/activeAppInfo") {
        return reply(200, { value: { bundleId: "com.example.ios", name: "Example", pid: 42 } });
      }
      // Simulate WDA session expiration once on /wda/tap/0
      if (req.url === `/session/${activeSession}/wda/tap/0` && !expiredOnce) {
        expiredOnce = true;
        return reply(404, { value: { error: "invalid session id", message: "Session does not exist" } });
      }
      if (req.url.startsWith(`/session/${activeSession}/`)) {
        return reply(200, { value: null });
      }
      return reply(404, { value: { error: "not found" } });
    });

    const wda = new WdaHttpClient({ baseUrl });
    const st = await wda.status();
    expect(st).toMatchObject({ ready: true, osVersion: "18.1", device: "iPhone 16" });

    expect(await wda.source()).toContain("XCUIElementTypeButton");
    expect(await wda.screenshot()).toBe(Buffer.from("pngdata").toString("base64"));
    expect(await wda.activeAppInfo()).toMatchObject({ bundleId: "com.example.ios" });

    // First tap triggers 404 -> transparent re-creation of session wda-sess-2 -> succeeds!
    await wda.tap(100, 200);
    expect(wda.getCachedSessionId()).toBe("wda-sess-2");
    expect(sessionSeq).toBe(2);

    // Subsequent ops reuse wda-sess-2 without creating a third session
    await wda.doubleTap(10, 20);
    await wda.longPress(10, 20, 600);
    await wda.swipe(10, 20, 100, 200, 250);
    await wda.typeText("hello");
    await wda.pressButton("home");
    await wda.launchApp("com.example.ios");
    await wda.terminateApp("com.example.ios");
    await wda.openUrl("https://example.com");
    expect(sessionSeq).toBe(2);
    expect(calls.some((c) => c.includes("/wda/dragfromtoforduration"))).toBe(true);
    expect(calls.some((c) => c.includes("/wda/apps/launch"))).toBe(true);
  });

  it("drives loopback Android Hot HTTP endpoints cleanly", async () => {
    const actions: Record<string, unknown>[] = [];
    const baseUrl = await startHttpMock((req, reply) => {
      if (req.url === "/status") {
        return reply(200, {
          ready: true,
          screenSize: { width: 1080, height: 2400 },
          foregroundApp: "com.example.shop",
        });
      }
      if (req.url === "/hierarchy") {
        return reply(200, { xml: "<hierarchy><node class='android.widget.Button' text='Buy' clickable='true'/></hierarchy>" });
      }
      if (req.url === "/screenshot") {
        return reply(200, { mimeType: "image/png", base64: Buffer.from("abc").toString("base64") });
      }
      if (req.url === "/foreground") {
        return reply(200, { foregroundApp: "com.example.shop" });
      }
      if (req.url === "/action") {
        actions.push(req.body);
        return reply(200, { ok: true });
      }
      return reply(404, {});
    });

    const hot = new AndroidHotHttpClient({ baseUrl });
    expect(await hot.status()).toMatchObject({
      ready: true,
      screenSize: { width: 1080, height: 2400 },
      foregroundApp: "com.example.shop",
    });
    expect((await hot.hierarchy()).xml).toContain("Buy");
    expect((await hot.screenshot()).mimeType).toBe("image/png");
    expect(await hot.foreground()).toBe("com.example.shop");
    await hot.action({ action: "tap", x: 50, y: 60 });
    expect(actions).toEqual([{ action: "tap", x: 50, y: 60 }]);
  });

  it("sanitizes stale/nonexistent SDKROOT on darwin while keeping valid paths and non-darwin env", () => {
    const staleDarwin = buildMobileSubprocessEnv(
      {
        PATH: "/usr/bin:/bin",
        SDKROOT: "/Library/Developer/CommandLineTools/SDKs/MacOSX14.5.sdk",
        ANTHROPIC_API_KEY: "sk-ant-secret",
      },
      {
        platform: "darwin",
        exists: (p) => p === "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
      },
    );
    expect(staleDarwin.SDKROOT).toBeUndefined();
    expect(staleDarwin.ANTHROPIC_API_KEY).toBeUndefined();
    expect(staleDarwin.PATH).toBe("/usr/bin:/bin");

    const emptyDarwin = buildMobileSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: "   " },
      { platform: "darwin", exists: () => true },
    );
    expect(emptyDarwin.SDKROOT).toBeUndefined();

    const validSdkPath =
      "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk";
    const validDarwin = buildMobileSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: validSdkPath },
      { platform: "darwin", exists: (p) => p === validSdkPath },
    );
    expect(validDarwin.SDKROOT).toBe(validSdkPath);

    const linuxEnv = buildMobileSubprocessEnv(
      { PATH: "/usr/bin", SDKROOT: "/nonexistent/sdk" },
      { platform: "linux", exists: () => false },
    );
    expect(linuxEnv.SDKROOT).toBe("/nonexistent/sdk");
  });

  it("supports safe IosCliAdapter idb UI methods and automatic ios_idb fallback in MobileCuaBridge while preserving WDA priority and simctl lifecycle", async () => {
    const invocations: Array<{ cmd: string; args: string[] }> = [];
    const mockRun = async (
      cmd: string,
      args: readonly string[],
    ): Promise<SafeSubprocessResult> => {
      invocations.push({ cmd, args: [...args] });
      if (cmd === "/usr/bin/xcrun" && args[0] === "simctl" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-18-1": [
                { udid: "SIM-UDID-1", name: "iPhone 16 Pro", state: "Booted" },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "/usr/bin/xcrun" && args[0] === "simctl" && args[1] === "help") {
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      if (cmd === "/usr/bin/xcrun" && args[0] === "devicectl") {
        return { exitCode: 1, stdout: "", stderr: "unavailable" };
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    };

    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      runSubprocess: mockRun,
    });
    expect(iosCli.hasIdb()).toBe(true);

    // Direct IosCliAdapter idb methods
    await iosCli.idbTap("SIM-UDID-1", 120.4, 240.6);
    await iosCli.idbTap("SIM-UDID-1", 50, 60, { durationSec: 0.75 });
    await iosCli.idbDoubleTap("SIM-UDID-1", 15, 25, { delayMs: 5 });
    await iosCli.idbSwipe("SIM-UDID-1", 10, 500, 10, 100, { durationSec: 0.35 });
    await iosCli.idbTypeText("SIM-UDID-1", "hello world");
    await iosCli.idbTypeText("SIM-UDID-1", "-flag-like");
    await iosCli.idbPressButton("SIM-UDID-1", "HOME");
    await iosCli.idbPressKey("SIM-UDID-1", 40);

    expect(invocations).toEqual([
      { cmd: "/usr/local/bin/idb", args: ["ui", "tap", "--udid", "SIM-UDID-1", "120", "241"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "tap", "--udid", "SIM-UDID-1", "--duration", "0.75", "50", "60"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "tap", "--udid", "SIM-UDID-1", "15", "25"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "tap", "--udid", "SIM-UDID-1", "15", "25"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "swipe", "--udid", "SIM-UDID-1", "--duration", "0.35", "10", "500", "10", "100"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "text", "--udid", "SIM-UDID-1", "hello world"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "text", "--udid", "SIM-UDID-1", "--", "-flag-like"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "button", "--udid", "SIM-UDID-1", "HOME"] },
      { cmd: "/usr/local/bin/idb", args: ["ui", "key", "--udid", "SIM-UDID-1", "40"] },
    ]);

    // Wire into MobileCuaBridge -> DefaultMobileCuaDriverBackend (no WDA hotDriverUrl -> automatic ios_idb fallback!)
    invocations.length = 0;
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [{ deviceId: "SIM-UDID-1", platform: "ios", kind: "simulator", allowWrite: true }],
      },
      iosCli,
    });

    const tapRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "tap",
      point: { x: 100, y: 200, space: "image_px" },
    });
    expect(tapRes.driverUsed).toBe("ios_idb");

    const dblRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "double_tap",
      point: { x: 110, y: 210, space: "image_px" },
    });
    expect(dblRes.driverUsed).toBe("ios_idb");

    const lpRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "long_press",
      point: { x: 120, y: 220, space: "image_px" },
      durationMs: 900,
    });
    expect(lpRes.driverUsed).toBe("ios_idb");

    const swipeRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "swipe",
      direction: "up",
      durationMs: 300,
    });
    expect(swipeRes.driverUsed).toBe("ios_idb");

    const typeRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "type_text",
      text: "hello ios",
    });
    expect(typeRes.driverUsed).toBe("ios_idb");

    const keyRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "press_key",
      key: "enter",
    });
    expect(keyRes.driverUsed).toBe("ios_idb");

    const homeRes = await bridge.action({ deviceId: "SIM-UDID-1", action: "home" });
    expect(homeRes.driverUsed).toBe("ios_idb");

    const backRes = await bridge.action({ deviceId: "SIM-UDID-1", action: "back" });
    expect(backRes.driverUsed).toBe("ios_idb");

    // App lifecycle + open_url stay on simctl
    const launchRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "launch_app",
      appId: "com.example.demo",
    });
    expect(launchRes.driverUsed).toBe("ios_simctl");

    const stopRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "stop_app",
      appId: "com.example.demo",
    });
    expect(stopRes.driverUsed).toBe("ios_simctl");

    const openUrlRes = await bridge.action({
      deviceId: "SIM-UDID-1",
      action: "open_url",
      url: "https://example.com",
    });
    expect(openUrlRes.driverUsed).toBe("ios_simctl");

    expect(invocations.some((i) => i.cmd === "/usr/local/bin/idb" && i.args[1] === "tap")).toBe(true);
    expect(invocations.some((i) => i.cmd === "/usr/local/bin/idb" && i.args[1] === "swipe")).toBe(true);
    expect(invocations.some((i) => i.cmd === "/usr/local/bin/idb" && i.args[1] === "text")).toBe(true);
    expect(invocations.some((i) => i.cmd === "/usr/local/bin/idb" && i.args[1] === "key" && i.args[4] === "40")).toBe(true);
    expect(invocations.some((i) => i.cmd === "/usr/local/bin/idb" && i.args[1] === "button" && i.args[4] === "HOME")).toBe(true);
    expect(invocations.some((i) => i.cmd === "/usr/bin/xcrun" && i.args[1] === "launch")).toBe(true);

    // WDA loopback hotDriverUrl STILL takes highest priority over idb when configured
    const wdaCalls: string[] = [];
    const wdaUrl = await startHttpMock((req, reply) => {
      wdaCalls.push(`${req.method} ${req.url}`);
      if (req.method === "POST" && req.url === "/session") {
        return reply(200, { sessionId: "wda-priority-1", value: { sessionId: "wda-priority-1" } });
      }
      return reply(200, { value: null });
    });

    const backendWithWda = new DefaultMobileCuaDriverBackend(
      () =>
        MobileCuaPolicySchema.parse({
          enabled: true,
          hotDriverUrls: { "SIM-UDID-1": wdaUrl },
        }),
      { iosCli },
    );
    const wdaTap = await backendWithWda.executeAction({
      device: {
        deviceId: "SIM-UDID-1",
        name: "iPhone 16 Pro",
        platform: "ios",
        kind: "simulator",
        state: "booted",
        driver: "ios_wda_http",
      },
      action: "tap",
      x: 50,
      y: 80,
    });
    expect(wdaTap.driverUsed).toBe("ios_wda_http");
    expect(wdaCalls.some((c) => c.includes("/wda/tap/0"))).toBe(true);

    // Without WDA and without idb, simulator UI action fails cleanly with DRIVER_UNAVAILABLE
    const noIdbCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: null,
      runSubprocess: mockRun,
    });
    const backendNoIdb = new DefaultMobileCuaDriverBackend(
      () => MobileCuaPolicySchema.parse({ enabled: true }),
      { iosCli: noIdbCli },
    );
    await expect(
      backendNoIdb.executeAction({
        device: {
          deviceId: "SIM-UDID-1",
          name: "iPhone 16 Pro",
          platform: "ios",
          kind: "simulator",
          state: "booted",
          driver: "ios_simctl",
        },
        action: "tap",
        x: 10,
        y: 20,
      }),
    ).rejects.toThrow(/DRIVER_UNAVAILABLE/);
  });

  it("filters out simulated devices in listDevicectlDevices and never lets devicectl/offline overwrite booted simctl simulators", async () => {
    const realisticDevicectlJson = {
      info: { outcome: "success" },
      result: {
        devices: [
          {
            identifier: "11111111-2222-3333-4444-555555555555",
            visibilityClass: "default",
            connectionProperties: {
              pairingState: "paired",
              tunnelState: "unavailable",
            },
            deviceProperties: {
              name: "iPhone 17 Pro",
              osVersionNumber: "26.0",
            },
            hardwareProperties: {
              udid: "SIM-BOOTED-UDID",
              reality: "simulated",
              platform: "iOS",
              marketingName: "iPhone 17 Pro",
            },
          },
          {
            identifier: "22222222-3333-4444-5555-666666666666",
            visibilityClass: "default",
            connectionProperties: {
              pairingState: "paired",
              tunnelState: "connected",
            },
            deviceProperties: {
              name: "iPhone 17 Air",
              osVersionNumber: "26.0",
            },
            hardwareProperties: {
              udid: "SIM-OFFLINE-UDID",
              reality: "simulated",
              platform: "iOS",
              marketingName: "iPhone 17 Air",
            },
          },
          {
            identifier: "33333333-4444-5555-6666-777777777777",
            visibilityClass: "default",
            connectionProperties: {
              pairingState: "paired",
              tunnelState: "connected",
            },
            deviceProperties: {
              name: "Physical iPhone",
              osVersionNumber: "18.4",
            },
            hardwareProperties: {
              udid: "REAL-IPHONE-UDID",
              reality: "physical",
              platform: "iOS",
              marketingName: "iPhone 16 Pro",
            },
          },
          {
            identifier: "44444444-5555-6666-7777-888888888888",
            visibilityClass: "default",
            connectionProperties: {
              pairingState: "paired",
              tunnelState: "connected",
            },
            deviceProperties: {
              name: "Apple Watch",
              osVersionNumber: "11.0",
            },
            hardwareProperties: {
              udid: "REAL-WATCH-UDID",
              reality: "physical",
              platform: "watchOS",
              marketingName: "Apple Watch Series 10",
            },
          },
        ],
      },
    };

    const mockRun = async (
      cmd: string,
      args: readonly string[],
    ): Promise<SafeSubprocessResult> => {
      if (cmd === "/usr/bin/xcrun" && args[0] === "simctl" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
                { udid: "SIM-BOOTED-UDID", name: "iPhone 17 Pro", state: "Booted" },
                { udid: "SIM-OFFLINE-UDID", name: "iPhone 17 Air", state: "Shutdown" },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "/usr/bin/xcrun" && args[0] === "devicectl" && args[1] === "list") {
        const outIdx = args.indexOf("--json-output");
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1]!, JSON.stringify(realisticDevicectlJson), "utf8");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "/usr/local/bin/idb") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      runSubprocess: mockRun,
    });

    // 1. Direct listDevicectlDevices excludes `reality: "simulated"` and non-iOS platforms
    const devicectlOnly = await iosCli.listDevicectlDevices({ includeOffline: true });
    expect(devicectlOnly).toEqual([
      {
        deviceId: "REAL-IPHONE-UDID",
        name: "Physical iPhone",
        platform: "ios",
        kind: "real",
        state: "online",
        osVersion: "18.4",
        model: "iPhone 16 Pro",
        driver: "ios_devicectl",
      },
    ]);

    // 2. End-to-end MobileCuaBridge.devices() keeps simulators as kind="simulator", driver="ios_simctl"
    //    and real physical devices as kind="real", driver="ios_devicectl"
    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [
          { deviceId: "SIM-BOOTED-UDID", platform: "ios", kind: "simulator", allowWrite: true },
        ],
      },
      iosCli,
    });

    const { devices } = await bridge.devices({ platform: "ios", includeOffline: true });
    const bootedSim = devices.find((d) => d.deviceId === "SIM-BOOTED-UDID");
    const offlineSim = devices.find((d) => d.deviceId === "SIM-OFFLINE-UDID");
    const realPhone = devices.find((d) => d.deviceId === "REAL-IPHONE-UDID");

    expect(bootedSim).toMatchObject({
      deviceId: "SIM-BOOTED-UDID",
      kind: "simulator",
      state: "booted",
      driver: "ios_simctl",
    });
    expect(offlineSim).toMatchObject({
      deviceId: "SIM-OFFLINE-UDID",
      kind: "simulator",
      state: "offline",
      driver: "ios_simctl",
    });
    expect(realPhone).toMatchObject({
      deviceId: "REAL-IPHONE-UDID",
      kind: "real",
      state: "online",
      driver: "ios_devicectl",
    });
    expect(devices.find((d) => d.deviceId === "REAL-WATCH-UDID")).toBeUndefined();

    // Verify resolveDevice (which passes includeOffline: true) preserves simulator kind so ios_idb action works!
    const tapRes = await bridge.action({
      deviceId: "SIM-BOOTED-UDID",
      action: "tap",
      point: { x: 40, y: 80, space: "image_px" },
    });
    expect(tapRes.driverUsed).toBe("ios_idb");

    // 3. Defense-in-depth: even if listDevicectlDevices returns an overlapping deviceId directly,
    //    DefaultMobileCuaDriverBackend.listDevices never lets an offline or ios_devicectl entry
    //    overwrite an existing booted / simulator (ios_simctl) entry.
    const overlappingIosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: null,
      idbBin: null,
    });
    overlappingIosCli.listSimulators = async () => [
      {
        deviceId: "SIM-OVERLAP-1",
        name: "iPhone 17 Pro",
        platform: "ios",
        kind: "simulator",
        state: "booted",
        driver: "ios_simctl",
      },
      {
        deviceId: "SIM-OVERLAP-2",
        name: "iPhone 17 Mini",
        platform: "ios",
        kind: "simulator",
        state: "offline",
        driver: "ios_simctl",
      },
      // Duplicate offline simulator entry should also never downgrade the booted entry
      {
        deviceId: "SIM-OVERLAP-1",
        name: "iPhone 17 Pro (stale)",
        platform: "ios",
        kind: "simulator",
        state: "offline",
        driver: "ios_simctl",
      },
    ];
    overlappingIosCli.listDevicectlDevices = async () => [
      {
        deviceId: "SIM-OVERLAP-1",
        name: "iPhone 17 Pro",
        platform: "ios",
        kind: "real",
        state: "offline",
        driver: "ios_devicectl",
      },
      {
        deviceId: "SIM-OVERLAP-2",
        name: "iPhone 17 Mini",
        platform: "ios",
        kind: "real",
        state: "online",
        driver: "ios_devicectl",
      },
      {
        deviceId: "REAL-ONLY-1",
        name: "Developer iPhone",
        platform: "ios",
        kind: "real",
        state: "online",
        driver: "ios_devicectl",
      },
    ];

    const backend = new DefaultMobileCuaDriverBackend(
      () => MobileCuaPolicySchema.parse({ enabled: true }),
      { iosCli: overlappingIosCli },
    );
    const merged = await backend.listDevices({ platform: "ios", includeOffline: true });
    expect(merged.find((d) => d.deviceId === "SIM-OVERLAP-1")).toMatchObject({
      kind: "simulator",
      state: "booted",
      driver: "ios_simctl",
    });
    expect(merged.find((d) => d.deviceId === "SIM-OVERLAP-2")).toMatchObject({
      kind: "simulator",
      state: "offline",
      driver: "ios_simctl",
    });
    expect(merged.find((d) => d.deviceId === "REAL-ONLY-1")).toMatchObject({
      kind: "real",
      state: "online",
      driver: "ios_devicectl",
    });
  });
});
