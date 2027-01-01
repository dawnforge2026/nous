import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AndroidHotHttpClient,
  assertLoopbackMobileDriverUrl,
  assertSafeMobileOpenUrl,
  buildMobileSubprocessEnv,
  compactMobileScreenshotBuffer,
  inferIosLogicalScreenSizeFromPhysicalPixels,
  inspectMobileImageDimensions,
  IosCliAdapter,
  MOBILE_CUA_INLINE_IMAGE_MAX_BYTES,
  runSafeMobileSubprocess,
  WDA_WEBDRIVER_KEYCODES,
  WdaHttpClient,
  type MobileImageTranscodeFn,
  type SafeSubprocessResult,
} from "./mobile-hot-driver.js";
import { isProcessAlive } from "./platform/process-tree.js";
import {
  DefaultMobileCuaDriverBackend,
  evaluateMobileCuaPolicy,
  MobileCuaBridge,
  type MobileCuaDriverBackend,
} from "./mobile-cua.js";
import { parseIosWdaOrIdbTree } from "./mobile-cua-tree.js";
import { HarmonyHdcAdapter } from "./mobile-harmony-driver.js";
import { MobileCuaPolicySchema, type MobileCuaDeviceInfo } from "@nous/protocol";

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
      // Simulate WDA session expiration once on /wda/tap
      if (req.url === `/session/${activeSession}/wda/tap` && !expiredOnce) {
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

  it("uses modern Appium WDA POST /wda/tap first and falls back once to legacy /wda/tap/0 on HTTP 404 / Unhandled endpoint", async () => {
    // 1. Modern Appium WDA (v7+ / v11+): only /wda/tap exists, /wda/tap/0 is unhandled
    const modernCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const modernUrl = await startHttpMock((req, reply) => {
      if (req.method === "POST" && req.url === "/session") {
        return reply(200, { sessionId: "wda-modern-1", value: { sessionId: "wda-modern-1" } });
      }
      if (req.method === "POST" && req.url === "/session/wda-modern-1/wda/tap") {
        modernCalls.push({ url: req.url, body: req.body });
        return reply(200, { value: null });
      }
      if (req.url.endsWith("/wda/tap/0")) {
        return reply(404, { value: `Unhandled endpoint: ${req.url}` });
      }
      return reply(200, { value: null });
    });

    const modernWda = new WdaHttpClient({ baseUrl: modernUrl });
    await modernWda.tap(142, 318);
    expect(modernCalls).toEqual([{ url: "/session/wda-modern-1/wda/tap", body: { x: 142, y: 318 } }]);

    // 2. Legacy WDA returning 404 "Unhandled endpoint" for /wda/tap -> falls back to /wda/tap/0 without recreating session
    let legacySessionSeq = 0;
    const legacyCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const legacyUnhandledUrl = await startHttpMock((req, reply) => {
      if (req.method === "POST" && req.url === "/session") {
        legacySessionSeq += 1;
        return reply(200, {
          sessionId: `wda-legacy-${legacySessionSeq}`,
          value: { sessionId: `wda-legacy-${legacySessionSeq}` },
        });
      }
      if (req.url.endsWith("/wda/tap")) {
        legacyCalls.push({ url: req.url, body: req.body });
        return reply(404, { value: `Unhandled endpoint: ${req.url}` });
      }
      if (req.url.endsWith("/wda/tap/0")) {
        legacyCalls.push({ url: req.url, body: req.body });
        return reply(200, { value: null });
      }
      return reply(200, { value: null });
    });

    const legacyUnhandledWda = new WdaHttpClient({ baseUrl: legacyUnhandledUrl });
    await legacyUnhandledWda.tap(88, 199);
    expect(legacySessionSeq).toBe(1);
    expect(legacyCalls).toEqual([
      { url: "/session/wda-legacy-1/wda/tap", body: { x: 88, y: 199 } },
      { url: "/session/wda-legacy-1/wda/tap/0", body: { x: 88, y: 199 } },
    ]);

    // 3. Minimal legacy mock returning generic 404 for /wda/tap -> still falls back to /wda/tap/0
    const minimalCalls: string[] = [];
    const minimalLegacyUrl = await startHttpMock((req, reply) => {
      if (req.method === "POST" && req.url === "/session") {
        return reply(200, { sessionId: "wda-min-1", value: { sessionId: "wda-min-1" } });
      }
      minimalCalls.push(`${req.method} ${req.url}`);
      if (req.url.endsWith("/wda/tap/0")) {
        return reply(200, { value: null });
      }
      if (req.url.endsWith("/wda/tap")) {
        return reply(404, { value: { error: "not found" } });
      }
      return reply(200, { value: null });
    });

    const minimalLegacyWda = new WdaHttpClient({ baseUrl: minimalLegacyUrl });
    await minimalLegacyWda.tap(20, 40);
    expect(minimalCalls.some((c) => c === "POST /session/wda-min-1/wda/tap")).toBe(true);
    expect(minimalCalls.some((c) => c === "POST /session/wda-min-1/wda/tap/0")).toBe(true);

    // 4. Non-404 non-unhandled server error (500) surfaces error without falling back to /wda/tap/0
    const errCalls: string[] = [];
    const errUrl = await startHttpMock((req, reply) => {
      if (req.method === "POST" && req.url === "/session") {
        return reply(200, { sessionId: "wda-err-1", value: { sessionId: "wda-err-1" } });
      }
      errCalls.push(`${req.method} ${req.url}`);
      if (req.url.endsWith("/wda/tap")) {
        return reply(500, { value: { error: "unknown error", message: "springboard crashed" } });
      }
      return reply(200, { value: null });
    });

    const errWda = new WdaHttpClient({ baseUrl: errUrl });
    await expect(errWda.tap(10, 20)).rejects.toThrow(/springboard crashed/);
    expect(errCalls.some((c) => c.endsWith("/wda/tap/0"))).toBe(false);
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
      harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null }),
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
    expect(wdaCalls.some((c) => c.endsWith("/wda/tap"))).toBe(true);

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
        transport: "usb",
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
      harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null }),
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

  it("scales iOS 3x Retina simulator coordinates in logical points (direction, screen_norm, image_px, @mN) and honors simctl JPEG/resize/inline fallback", async () => {
    const makeFakePng = (width: number, height: number, totalBytes: number): Buffer => {
      const buf = Buffer.alloc(Math.max(32, totalBytes), 0x42);
      // PNG signature + IHDR chunk header + width/height big-endian
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write("IHDR", 12, "ascii");
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf;
    };

    const makeFakeJpeg = (width: number, height: number, totalBytes: number): Buffer => {
      const buf = Buffer.alloc(Math.max(24, totalBytes), 0x11);
      // SOI (FF D8) + SOF0 (FF C0) with segLen=17, precision=8, height, width + EOI
      buf[0] = 0xff;
      buf[1] = 0xd8;
      buf[2] = 0xff;
      buf[3] = 0xc0;
      buf.writeUInt16BE(17, 4);
      buf[6] = 8;
      buf.writeUInt16BE(height, 7);
      buf.writeUInt16BE(width, 9);
      buf[buf.length - 2] = 0xff;
      buf[buf.length - 1] = 0xd9;
      return buf;
    };

    // Pure helpers: dimension inspection & Retina pixel-ratio inference
    const rawPng17 = makeFakePng(1206, 2622, 720_000);
    const smallJpg720 = makeFakeJpeg(720, 1565, 92_000);
    expect(inspectMobileImageDimensions(rawPng17, "image/png")).toEqual({
      width: 1206,
      height: 2622,
    });
    expect(inspectMobileImageDimensions(smallJpg720, "image/jpeg")).toEqual({
      width: 720,
      height: 1565,
    });
    expect(inferIosLogicalScreenSizeFromPhysicalPixels({ width: 1206, height: 2622 }, "iPhone 17")).toEqual({
      width: 402,
      height: 874,
      density: 3,
    });
    expect(inferIosLogicalScreenSizeFromPhysicalPixels({ width: 2622, height: 1206 }, "iPhone 17")).toEqual({
      width: 874,
      height: 402,
      density: 3,
    });
    expect(inferIosLogicalScreenSizeFromPhysicalPixels({ width: 750, height: 1334 }, "iPhone SE")).toEqual({
      width: 375,
      height: 667,
      density: 2,
    });
    expect(inferIosLogicalScreenSizeFromPhysicalPixels({ width: 1668, height: 2388 }, "iPad Pro 11")).toEqual({
      width: 834,
      height: 1194,
      density: 2,
    });

    const idbTreeIphone17 = [
      {
        type: "Application",
        role: "AXApplication",
        AXLabel: "Nous",
        frame: { x: 0, y: 0, width: 402, height: 874 },
        enabled: true,
      },
      {
        type: "PopUpButton",
        role: "AXPopUpButton",
        AXUniqueId: "menu_btn",
        AXLabel: "More",
        frame: { x: 340, y: 56, width: 44, height: 44 },
        enabled: true,
      },
    ];

    const calls: Array<{ cmd: string; args: string[] }> = [];
    let describeAllCount = 0;

    const mockRun = async (
      cmd: string,
      args: readonly string[],
    ): Promise<SafeSubprocessResult> => {
      calls.push({ cmd, args: [...args] });
      if (cmd === "/usr/bin/xcrun" && args[0] === "simctl" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
                { udid: "IPHONE-17-SIM", name: "iPhone 17", state: "Booted" },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "/usr/bin/xcrun" && args[0] === "devicectl") {
        return { exitCode: 1, stdout: "", stderr: "no real devices" };
      }
      if (cmd === "/usr/bin/xcrun" && args[0] === "simctl" && args[1] === "io" && args[3] === "screenshot") {
        const typeFlag = args[4] ?? "";
        const outPath = args[5]!;
        if (typeFlag === "--type=jpeg") {
          writeFileSync(outPath, makeFakeJpeg(1206, 2622, 340_000));
        } else {
          writeFileSync(outPath, makeFakePng(1206, 2622, 720_000));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "/usr/bin/sips") {
        const outIdx = args.indexOf("--out");
        const outPath = outIdx >= 0 ? args[outIdx + 1]! : "";
        const fmtIdx = args.indexOf("format");
        const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : undefined;
        const wIdx = args.indexOf("--resampleWidth");
        const targetW = wIdx >= 0 ? Number(args[wIdx + 1]) : 1206;
        const targetH = Math.round((targetW * 2622) / 1206);
        if (fmt === "jpeg") {
          const qIdx = args.indexOf("formatOptions");
          const q = qIdx >= 0 ? Number(args[qIdx + 1]) : 80;
          const bytes = Math.round((targetW / 1206) * (q / 100) * 200_000);
          writeFileSync(outPath, makeFakeJpeg(targetW, targetH, bytes));
        } else {
          // Resized PNG still > 512 KiB at 1080px, triggering compact JPEG fallback when inlineImage !== false
          const bytes = targetW >= 900 ? 610_000 : 280_000;
          writeFileSync(outPath, makeFakePng(targetW, targetH, bytes));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd === "/usr/local/bin/idb" && args[1] === "describe-all") {
        describeAllCount += 1;
        return { exitCode: 0, stdout: JSON.stringify(idbTreeIphone17), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: "/usr/local/bin/idb",
      sipsBin: "/usr/bin/sips",
      runSubprocess: mockRun,
    });

    const bridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [
          { deviceId: "IPHONE-17-SIM", platform: "ios", kind: "simulator", allowWrite: true },
        ],
      },
      iosCli,
      harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null }),
    });

    // 1. Fresh swipe(direction="up") resolves & caches 402x874 logical points via idb Application frame
    await bridge.action({
      deviceId: "IPHONE-17-SIM",
      action: "swipe",
      direction: "up",
      durationMs: 300,
    });
    const firstSwipe = calls.find((c) => c.cmd === "/usr/local/bin/idb" && c.args[1] === "swipe");
    expect(firstSwipe?.args).toEqual([
      "ui",
      "swipe",
      "--udid",
      "IPHONE-17-SIM",
      "--duration",
      "0.3",
      "201",
      "699",
      "201",
      "175",
    ]);
    expect(describeAllCount).toBe(1);

    // 2. Subsequent screen_norm tap & swipe reuse cached 402x874 (no extra describe-all call!)
    calls.length = 0;
    await bridge.action({
      deviceId: "IPHONE-17-SIM",
      action: "tap",
      point: { x: 0.5, y: 0.75, space: "screen_norm" },
    });
    expect(describeAllCount).toBe(1);
    const normTap = calls.find((c) => c.cmd === "/usr/local/bin/idb" && c.args[1] === "tap");
    expect(normTap?.args).toEqual(["ui", "tap", "--udid", "IPHONE-17-SIM", "201", "656"]);

    calls.length = 0;
    await bridge.action({
      deviceId: "IPHONE-17-SIM",
      action: "swipe",
      point: { x: 0.5, y: 0.75, space: "screen_norm" },
      endPoint: { x: 0.5, y: 0.25, space: "screen_norm" },
      durationMs: 250,
    });
    const normSwipe = calls.find((c) => c.cmd === "/usr/local/bin/idb" && c.args[1] === "swipe");
    expect(normSwipe?.args).toEqual([
      "ui",
      "swipe",
      "--udid",
      "IPHONE-17-SIM",
      "--duration",
      "0.25",
      "201",
      "656",
      "201",
      "219",
    ]);

    // 3. Explicit JPEG + maxWidth=720 + quality=80 screenshot honors all params without polluting logical screenSize
    calls.length = 0;
    const jpegShot = await bridge.screenshot({
      deviceId: "IPHONE-17-SIM",
      format: "jpeg",
      maxWidth: 720,
      quality: 80,
    });
    expect(jpegShot.driverUsed).toBe("ios_simctl");
    expect(jpegShot.mimeType).toBe("image/jpeg");
    expect(jpegShot.byteSize).toBeLessThanOrEqual(MOBILE_CUA_INLINE_IMAGE_MAX_BYTES);
    expect(jpegShot.imageSizePx).toEqual({ width: 720, height: 1565 });
    expect(jpegShot.screenSize).toEqual({ width: 402, height: 874, density: 3 });
    expect(
      calls.some(
        (c) =>
          c.cmd === "/usr/bin/xcrun" &&
          c.args.includes("screenshot") &&
          c.args.includes("--type=jpeg"),
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.cmd === "/usr/bin/sips" &&
          c.args.includes("jpeg") &&
          c.args.includes("80") &&
          c.args.includes("--resampleWidth") &&
          c.args.includes("720"),
      ),
    ).toBe(true);

    // 4. image_px tap against the resized 720x1565 JPEG maps proportionally to logical 402x874
    calls.length = 0;
    await bridge.action({
      deviceId: "IPHONE-17-SIM",
      action: "tap",
      point: { x: 360, y: 782, space: "image_px", screenshotId: jpegShot.screenshotId },
    });
    const imgPxTap = calls.find((c) => c.cmd === "/usr/local/bin/idb" && c.args[1] === "tap");
    expect(imgPxTap?.args).toEqual(["ui", "tap", "--udid", "IPHONE-17-SIM", "201", "437"]);

    // 5. Default screenshot (no format, inlineImage !== false) on oversized 720KB PNG auto-falls back to compact <= 512KB JPEG
    const autoShot = await bridge.screenshot({ deviceId: "IPHONE-17-SIM" });
    expect(autoShot.mimeType).toBe("image/jpeg");
    expect(autoShot.byteSize).toBeLessThanOrEqual(MOBILE_CUA_INLINE_IMAGE_MAX_BYTES);
    expect(autoShot.screenSize).toEqual({ width: 402, height: 874, density: 3 });
    expect(autoShot.imageSizePx?.width).toBeLessThanOrEqual(1080);

    // 6. Explicit inlineImage: false keeps PNG without JPEG fallback
    const rawPngShot = await bridge.screenshot({
      deviceId: "IPHONE-17-SIM",
      format: "png",
      inlineImage: false,
    });
    expect(rawPngShot.mimeType).toBe("image/png");
    expect(rawPngShot.byteSize).toBeGreaterThan(MOBILE_CUA_INLINE_IMAGE_MAX_BYTES);
    expect(rawPngShot.screenSize).toEqual({ width: 402, height: 874, density: 3 });

    // 7. Snapshot exposes SwiftUI Menu pop_up_button under interactiveOnly=true and @m1 tap passes logical bounds directly (zero double-scaling)
    calls.length = 0;
    const snap = await bridge.snapshot({ deviceId: "IPHONE-17-SIM", interactiveOnly: true });
    expect(snap.screenSize).toEqual({ width: 402, height: 874, density: 3 });
    expect(snap.tree).toHaveLength(1);
    expect(snap.tree[0]).toMatchObject({
      ref: "@m1",
      role: "pop_up_button",
      accessibilityId: "menu_btn",
      clickable: true,
      interactive: true,
    });
    await bridge.action({
      deviceId: "IPHONE-17-SIM",
      action: "tap",
      target: "@m1",
      snapshotId: snap.snapshotId,
    });
    const refTap = calls.find((c) => c.cmd === "/usr/local/bin/idb" && c.args[1] === "tap");
    expect(refTap?.args).toEqual(["ui", "tap", "--udid", "IPHONE-17-SIM", "362", "78"]);

    // 8. Without idb, simctl screenshot derives logical 402x874 from pre-resize 1206x2622 physical pixels even when maxWidth=720
    const noIdbCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: null,
      sipsBin: "/usr/bin/sips",
      runSubprocess: mockRun,
    });
    const bridgeNoIdb = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistDevices: [
          { deviceId: "IPHONE-17-SIM", platform: "ios", kind: "simulator", allowWrite: true },
        ],
      },
      iosCli: noIdbCli,
      harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null }),
    });
    const derivedShot = await bridgeNoIdb.screenshot({
      deviceId: "IPHONE-17-SIM",
      format: "jpeg",
      maxWidth: 720,
      quality: 80,
    });
    expect(derivedShot.imageSizePx).toEqual({ width: 720, height: 1565 });
    expect(derivedShot.screenSize).toEqual({ width: 402, height: 874, density: 3 });

    await bridge.dispose();
    await bridgeNoIdb.dispose();
  });

  it("enforces protectedDevices immunity, dynamic deviceRules CIDR/pattern/sensitive escalation, deviceCache/stream-frame efficiency, cross-platform <= 512 KiB compaction, iOS devicectl launch/stop & WDA WebDriver keycodes", async () => {
    // 1. Policy evaluation: protectedDevices ALWAYS wins over allowlistDevices & deviceRules CIDR/pattern
    const cloudPhone: MobileCuaDeviceInfo = {
      deviceId: "10.0.1.50:39123",
      name: "Cloud Phone",
      platform: "android",
      kind: "real",
      transport: "tcp",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };
    const personalPhone: MobileCuaDeviceInfo = {
      deviceId: "10.0.1.99:39123",
      name: "Personal Phone",
      platform: "android",
      kind: "real",
      transport: "tcp",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };
    const usbUnknownPhone: MobileCuaDeviceInfo = {
      deviceId: "USB-UNKNOWN-999",
      name: "Unknown USB Phone",
      platform: "android",
      kind: "real",
      transport: "usb",
      state: "online",
      foregroundApp: "com.example.demo",
      driver: "adb_wire",
    };

    const policy = MobileCuaPolicySchema.parse({
      enabled: true,
      mode: "allowlist_with_l2",
      allowRealDevices: true,
      allowUnlistedDevices: true,
      protectedDevices: [
        { deviceId: "10.0.1.99:39123", action: "require_l2" },
        { deviceId: "DENY-PERSONAL-1", action: "deny" },
      ],
      allowlistDevices: [{ deviceId: "10.0.1.99:39123", allowWrite: true }],
      deviceRules: [
        {
          id: "cloud-tcp",
          match: {
            platform: "android",
            kind: "real",
            transport: "tcp",
            cidr: "10.0.0.0/16",
            portRange: [39000, 39999],
          },
          readDecision: "allow_l1",
          writeDecision: "require_l2_soft",
          sessionGrantTtlMs: 3_600_000,
        },
      ],
    });

    // Protected device ignores allowlistDevices & CIDR rule on BOTH read and write!
    const protRead = evaluateMobileCuaPolicy(policy, { device: personalPhone }, "read");
    expect(protRead).toMatchObject({
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      approvalRuleId: "mobile_protected_device",
      deviceProtected: true,
    });
    const protDeny = evaluateMobileCuaPolicy(
      policy,
      { device: { ...personalPhone, deviceId: "DENY-PERSONAL-1" } },
      "read",
    );
    expect(protDeny).toMatchObject({
      allowed: false,
      reason: "DEVICE_PROTECTED",
      policyDecision: "deny",
      denyAllowSession: true,
    });

    // Cloud TCP device AND unprotected USB phone are Default-Allow (allow_l1)
    expect(evaluateMobileCuaPolicy(policy, { device: cloudPhone }, "read")).toMatchObject({
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
    });
    expect(evaluateMobileCuaPolicy(policy, { device: cloudPhone }, "write")).toMatchObject({
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
    });
    expect(evaluateMobileCuaPolicy(policy, { device: usbUnknownPhone }, "write")).toMatchObject({
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
    });

    // Banking foreground app defaults to deny, or single-use confirm when bankingAppAction="confirm"
    expect(
      evaluateMobileCuaPolicy(
        policy,
        { device: { ...cloudPhone, foregroundApp: "com.chase.mobile" } },
        "read",
      ),
    ).toMatchObject({
      allowed: false,
      reason: "APP_DENYLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory: "banking",
    });
    expect(
      evaluateMobileCuaPolicy(
        { ...policy, bankingAppAction: "confirm" },
        { device: { ...cloudPhone, foregroundApp: "com.chase.mobile" } },
        "read",
      ),
    ).toMatchObject({
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      approvalRuleId: "mobile_sensitive_app",
      sensitiveCategory: "banking",
    });

    // system_settings and messaging are NOT blocked by default
    expect(
      evaluateMobileCuaPolicy(
        policy,
        { device: { ...cloudPhone, foregroundApp: "com.android.settings" } },
        "write",
      ),
    ).toMatchObject({ allowed: true, policyDecision: "allow_l1" });
    expect(
      evaluateMobileCuaPolicy(
        policy,
        { device: { ...cloudPhone, foregroundApp: "com.whatsapp" } },
        "write",
      ),
    ).toMatchObject({ allowed: true, policyDecision: "allow_l1" });

    // 2. deviceCache hit avoids redundant listDevices()/getForegroundApp() AND stream frames skip resolveDevice()
    let nowMs = 10_000;
    let listCalls = 0;
    let fgCalls = 0;
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const cacheBackend: MobileCuaDriverBackend = {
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
        listCalls += 1;
        return [cloudPhone];
      },
      async getForegroundApp() {
        fgCalls += 1;
        return "com.example.demo";
      },
      async captureTree() {
        return { driverUsed: "mock", foregroundApp: "com.example.demo", nodes: [] };
      },
      async captureScreenshot() {
        return {
          driverUsed: "mock",
          foregroundApp: "com.example.demo",
          mimeType: "image/png",
          data: tinyPng,
        };
      },
      async executeAction() {
        return { driverUsed: "mock" };
      },
    };
    const cachedBridge = new MobileCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowRealDevices: true,
        allowlistDevices: [{ deviceId: cloudPhone.deviceId, allowWrite: true }],
      },
      backend: cacheBackend,
      deviceCacheTtlMs: 12_000,
      foregroundThrottleMs: 1_500,
      now: () => nowMs,
    });

    await cachedBridge.preflight({ deviceId: cloudPhone.deviceId, operation: "read" });
    expect(listCalls).toBe(1);
    expect(fgCalls).toBe(0); // listDevices already returned foregroundApp!

    // Burst of actions & snapshots within cache/throttle window: ZERO extra listDevices() or getForegroundApp()!
    await cachedBridge.snapshot({ deviceId: cloudPhone.deviceId });
    await cachedBridge.action({ deviceId: cloudPhone.deviceId, action: "tap", point: { x: 0.5, y: 0.5, space: "screen_norm" } });
    await cachedBridge.action({ deviceId: cloudPhone.deviceId, action: "tap", point: { x: 0.5, y: 0.5, space: "screen_norm" } });
    expect(listCalls).toBe(1);
    expect(fgCalls).toBe(0);

    // Live stream frames MUST NEVER call listDevices()!
    const frames: number[] = [];
    await cachedBridge.startStream(
      { streamId: "cache-s1", deviceId: cloudPhone.deviceId, maxFps: 15 },
      {
        onFrame: (f) => frames.push(f.seq),
        onClosed: () => {},
      },
    );
    expect(frames).toEqual([1]);
    cachedBridge.ackStream("cache-s1", 1);
    await new Promise((r) => setTimeout(r, 90));
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(listCalls).toBe(1); // ZERO rescans during stream!
    cachedBridge.stopStream("cache-s1");

    // Advance past 12s TTL -> next call refreshes once
    nowMs += 15_000;
    await cachedBridge.preflight({ deviceId: cloudPhone.deviceId, operation: "read" });
    expect(listCalls).toBe(2);
    await cachedBridge.dispose();

    // 3. Cross-platform <= 512 KiB compaction across Android (adb_wire & android_hot_http), iOS WDA, and HarmonyOS
    const oversizedPng = Buffer.alloc(750 * 1024, 0x42);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedPng, 0);
    oversizedPng.writeUInt32BE(13, 8);
    oversizedPng.write("IHDR", 12, "ascii");
    oversizedPng.writeUInt32BE(1440, 16);
    oversizedPng.writeUInt32BE(3120, 20);

    const compactJpeg = Buffer.alloc(120 * 1024, 0xaa);
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x06, 0x40, 0x02, 0xd0]).copy(compactJpeg, 0);
    const transcodeCalls: Array<{ format: string; maxWidth?: number; quality?: number }> = [];
    const mockTranscode: MobileImageTranscodeFn = async (_buf, _mime, tOpts) => {
      transcodeCalls.push({ format: tOpts.format, maxWidth: tOpts.maxWidth, quality: tOpts.quality });
      return { data: compactJpeg, mimeType: "image/jpeg" };
    };
    const compactedRes = await compactMobileScreenshotBuffer(oversizedPng, "image/png", {
      format: "png",
      inlineImage: true,
      transcode: mockTranscode,
    });
    expect(compactedRes.mimeType).toBe("image/jpeg");
    expect(compactedRes.data.byteLength).toBeLessThanOrEqual(MOBILE_CUA_INLINE_IMAGE_MAX_BYTES);
    expect(transcodeCalls.length).toBeGreaterThanOrEqual(1);

    // 4. iOS devicectl offline/unplugged classification, native launch/terminate without WDA,
    //    WdaHttpClient.pressKey WebDriver keycodes, and parseGenericJsonNode AXFrame string parsing
    const devicectlCalls: string[][] = [];
    const iosCli = new IosCliAdapter({
      platform: "darwin",
      xcrunBin: "/usr/bin/xcrun",
      idbBin: null,
      runSubprocess: async (_cmd, args): Promise<SafeSubprocessResult> => {
        devicectlCalls.push([...args]);
        if (args[0] === "devicectl" && args[1] === "list") {
          const outPath = args[args.indexOf("--json-output") + 1]!;
          writeFileSync(
            outPath,
            JSON.stringify({
              result: {
                devices: [
                  {
                    identifier: "u1",
                    connectionProperties: { pairingState: "paired", tunnelState: "connected", transportType: "wired" },
                    deviceProperties: { name: "Connected Phone" },
                    hardwareProperties: { udid: "REAL-ONLINE", reality: "physical", platform: "iOS" },
                  },
                  {
                    identifier: "u2",
                    connectionProperties: { pairingState: "paired" }, // No tunnelState & no transportType -> unplugged/offline!
                    deviceProperties: { name: "Unplugged Paired Phone" },
                    hardwareProperties: { udid: "REAL-UNPLUGGED", reality: "physical", platform: "iOS" },
                  },
                  {
                    identifier: "u3",
                    connectionProperties: { pairingState: "paired", tunnelState: "disconnected", transportType: "localNetwork" },
                    deviceProperties: { name: "Disconnected WiFi Phone" },
                    hardwareProperties: { udid: "REAL-WIFI-OFFLINE", reality: "physical", platform: "iOS" },
                  },
                ],
              },
            }),
            "utf8",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "devicectl" && args[1] === "device" && args[2] === "info" && args[3] === "processes") {
          const outPath = args[args.indexOf("--json-output") + 1]!;
          writeFileSync(
            outPath,
            JSON.stringify({
              result: {
                runningProcesses: [
                  { processIdentifier: 4321, bundleIdentifier: "com.example.iosapp" },
                ],
              },
            }),
            "utf8",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const onlineOnly = await iosCli.listDevicectlDevices({ includeOffline: false });
    expect(onlineOnly.map((d) => d.deviceId)).toEqual(["REAL-ONLINE"]);
    const withOffline = await iosCli.listDevicectlDevices({ includeOffline: true });
    expect(withOffline.find((d) => d.deviceId === "REAL-UNPLUGGED")?.state).toBe("offline");
    expect(withOffline.find((d) => d.deviceId === "REAL-WIFI-OFFLINE")).toMatchObject({
      state: "offline",
      transport: "wireless",
    });

    // Native devicectl launch_app & stop_app on physical iOS device without WDA
    const iosBackend = new DefaultMobileCuaDriverBackend(
      () => MobileCuaPolicySchema.parse({ enabled: true, allowRealDevices: true }),
      { iosCli, harmonyHdc: new HarmonyHdcAdapter({ hdcBin: null }), transcodeImage: mockTranscode },
    );
    const launchRes = await iosBackend.executeAction({
      device: onlineOnly[0]!,
      action: "launch_app",
      appId: "com.example.iosapp",
    });
    expect(launchRes.driverUsed).toBe("ios_devicectl");
    expect(
      devicectlCalls.some((a) => a.join(" ") === "devicectl device process launch --device REAL-ONLINE com.example.iosapp"),
    ).toBe(true);
    const stopRes = await iosBackend.executeAction({
      device: onlineOnly[0]!,
      action: "stop_app",
      appId: "com.example.iosapp",
    });
    expect(stopRes.driverUsed).toBe("ios_devicectl");
    expect(
      devicectlCalls.some((a) => a.join(" ") === "devicectl device process terminate --device REAL-ONLINE --pid 4321"),
    ).toBe(true);

    // WDA pressKey sends WebDriver Unicode keycodes instead of literal words
    const wdaKeyPayloads: unknown[] = [];
    const wdaUrl = await startHttpMock((req, reply) => {
      if (req.url === "/session") {
        reply(200, { sessionId: "wda-sess-key", value: {} });
        return;
      }
      if (req.url.endsWith("/wda/keys")) {
        wdaKeyPayloads.push(req.body.value);
        reply(200, { value: null });
        return;
      }
      reply(200, { value: null });
    });
    const wda = new WdaHttpClient({ baseUrl: wdaUrl });
    await wda.pressKey("backspace");
    await wda.pressKey("escape");
    await wda.pressKey("tab");
    await wda.pressKey("enter");
    expect(wdaKeyPayloads).toEqual([
      [WDA_WEBDRIVER_KEYCODES.backspace],
      [WDA_WEBDRIVER_KEYCODES.escape],
      [WDA_WEBDRIVER_KEYCODES.tab],
      [WDA_WEBDRIVER_KEYCODES.enter],
    ]);

    // parseGenericJsonNode wires parseAxFrameString
    const parsedAx = parseIosWdaOrIdbTree(
      [
        {
          type: "Button",
          AXLabel: "Confirm",
          AXFrame: "{{10, 20}, {120, 44}}",
        },
      ],
      { interactiveOnly: true },
    );
    expect(parsedAx.tree[0]?.bounds).toEqual({ x: 10, y: 20, width: 120, height: 44 });
  });

  it("runSafeMobileSubprocess isolates POSIX child process groups (detached: true) so timeouts kill grandchildren", async () => {
    if (process.platform === "win32") return;

    const dir = mkdtempSync(join(tmpdir(), "nous-mobile-pgid-"));
    const grandPidFile = join(dir, "grandchild.pid");
    try {
      // Spawn a child that creates a long-lived grandchild, records grandchild PID, and sleeps
      await expect(
        runSafeMobileSubprocess(
          process.execPath,
          [
            "-e",
            `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandPidFile)}, String(gc.pid));
setInterval(() => {}, 10000);
`,
          ],
          { timeoutMs: 600 },
        ),
      ).rejects.toThrow(/timed out/i);

      expect(existsSync(grandPidFile)).toBe(true);
      const grandPid = Number(readFileSync(grandPidFile, "utf-8").trim());
      expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);
      // Wait briefly for OS reaping after SIGTERM/SIGKILL to the detached PGID
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && isProcessAlive(grandPid)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(isProcessAlive(grandPid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
