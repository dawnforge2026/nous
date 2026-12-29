import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AndroidHotHttpClient,
  assertLoopbackMobileDriverUrl,
  assertSafeMobileOpenUrl,
  WdaHttpClient,
} from "./mobile-hot-driver.js";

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
});
